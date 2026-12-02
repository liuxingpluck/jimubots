/**
 * Hub⇄Spoke 多分支会话隔离与映射持久化模块（`#394` #3 / `#395`）：
 * 1. 规范化并校验可选 `branchSessionId`，避免路径穿越或控制字符污染；
 * 2. 构造向后兼容的确定性 Mode A 会话 ID：`ses_peer_<targetBotId>_<nodeId>`（默认单线程）
 *    与 `ses_peer_<targetBotId>_<nodeId>_b<sha256(branchSessionId).slice(0,8)>`（隔离分支）；
 * 3. 维护每个友机节点的 `hubSessionId -> branchSessionId`（内存 + `<nodeDir>/branches.json` 持久化）
 *    及有界 `relayMessageId -> { requestId, branchSessionId }` 关联表，确保 Relay 回信与负责人插话精准回投对应分支。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as checks from '../../utils/Checks.ts';
import * as scaffoldMod from './ContextScaffold.ts';

/** 合法 `branchSessionId` 格式白名单（字母/数字起头，仅含安全字符，最长 128 位）。 */
const SAFE_BRANCH_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** Hub 隔离分支会话后缀正则（`_b` + 8 位小写十六进制 SHA-256 前缀）。 */
const PEER_BRANCH_SUFFIX_RE = /_b[0-9a-f]{8}$/u;

/** 单节点持久化保存的最大分支映射数量（超出按 FIFO 裁剪）。 */
const MAX_BRANCHES_PER_NODE = 200;

/** 内存中保留的最大 Relay 关联元数据条数。 */
const MAX_RELAY_META_ENTRIES = 1000;

/** 持久化在 `<nodeDir>/branches.json` 的分支映射文件名。 */
const BRANCHES_STORE_FILENAME = 'branches.json';

/** 单条 Relay 协同消息关联的 Spoke 请求与分支元数据。 */
export interface RelayBranchMeta {
  readonly requestId: string;           /** 关联的 Spoke chat_send 请求 ID */
  readonly branchSessionId?: string;    /** 可选关联的 Spoke 分支会话 ID */
}

/** 校验节点会话归属的单对象入参（`#783`）。 */
export interface MatchPeerNodeSessionInput {
  readonly sessionId: string;        /** 待核验的 Hub 会话 ID */
  readonly targetBotId: string;      /** 节点强绑定的目标机器人 ID */
  readonly nodeId: string;           /** 友机节点唯一 ID */
}

/** 校验 `channel/send` 桥接会话归属的单对象入参（`#783`）。 */
export interface MatchChannelSendSessionInput {
  readonly rawSessionId: unknown;        /** `channel/send` 载荷中的原始 sessionId */
  readonly source: unknown;              /** `channel/send` 载荷来源标识 */
  readonly nodeId: string;               /** 目标友机节点 ID */
  readonly targetBotId?: string;         /** 可选节点强绑定目标机器人 ID */
}

/** 解析 Spoke 入站帧目标本地会话的单对象入参（`#783`）。 */
export interface ResolveSpokeTargetSessionInput {
  readonly frameBranchSessionId: unknown;        /** Hub 回显的原始 branchSessionId */
  readonly pendingSessionId?: string;            /** 按 requestId 命中的本地挂起会话 ID */
  readonly lastRemoteSessionId?: string;         /** 最近一次远程对话会话 ID */
  readonly defaultRemoteSessionId: string;       /** 默认远程会话 ID（`ses_remote_<target>`） */
}

/**
 * 校验并规整可选的 `branchSessionId`（无效、超长、含 `..` 或保留原型键一律返回 undefined）。
 * @param raw 原始输入值。
 * @returns 规整后的安全分支会话 ID 或 undefined。
 */
export function normalizeBranchSessionId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;

  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes('..')) return undefined;
  if (!SAFE_BRANCH_SESSION_ID_RE.test(trimmed)) return undefined;

  if (trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') {
    return undefined;
  }

  return trimmed;
}

/**
 * 计算分支会话 ID 的 8 位小写十六进制 SHA-256 摘要片段。
 * @param branchSessionId 已通过安全校验的分支会话 ID。
 * @returns 8 位十六进制哈希字符串。
 */
export function hashBranchSessionId(branchSessionId: string): string {
  return crypto.createHash('sha256').update(branchSessionId).digest('hex').slice(0, 8);
}

/**
 * 构造 Mode A 严格按好友（及可选分支）隔离的确定性会话 ID：
 * - 缺省 `branchSessionId` 时保持精确向后兼容格式：`ses_peer_<targetBotId>_<nodeId>`；
 * - 携带有效 `branchSessionId` 时隔离为：`ses_peer_<targetBotId>_<nodeId>_b<sha256(branch).slice(0,8)>`。
 * @param targetBotId Hub 侧强绑定的目标机器人 ID。
 * @param nodeId 友机节点唯一 ID。
 * @param branchSessionId 可选 Spoke 本地分支会话 ID。
 * @returns 确定性隔离会话 ID。
 */
export function buildModeAPeerSessionId(
  targetBotId: string,
  nodeId: string,
  branchSessionId?: string,
): string {
  const safeBot = targetBotId.trim().replace(/[\s/\\:*?"<>|\0\r\n]+/gu, '_');
  const safeNode = scaffoldMod.validatePeerNodeId(nodeId);
  const baseId = `ses_peer_${safeBot}_${safeNode}`;
  const cleanBranch = normalizeBranchSessionId(branchSessionId);
  if (cleanBranch === undefined) return baseId;

  return `${baseId}_b${hashBranchSessionId(cleanBranch)}`;
}

/**
 * 判断指定 Hub `sessionId` 是否归属某友机节点的 Mode A 基础会话或其任意 `_b<8hex>` 分支会话。
 * @param input 待核验会话 ID、目标机器人 ID 与节点 ID。
 * @returns 归属该节点返回 true。
 */
export function matchesPeerNodeSession(input: MatchPeerNodeSessionInput): boolean {
  const cleanSid = input.sessionId.trim();
  if (cleanSid.length === 0) return false;

  const baseId = buildModeAPeerSessionId(input.targetBotId, input.nodeId);
  if (cleanSid === baseId) return true;

  return (
    cleanSid.startsWith(`${baseId}_b`)
    && cleanSid.length === baseId.length + 10
    && PEER_BRANCH_SUFFIX_RE.test(cleanSid)
  );
}

/**
 * 核验 `channel/send` 桥接事件中的 `sessionId` 是否合法归属指定友机节点（支持 Mode A 分支后缀）。
 * @param input 原始会话字段、来源、节点 ID 与可选目标机器人 ID。
 * @returns 允许转发返回 `{ allowed: true, hubSessionId }`，否则返回 `{ allowed: false }`。
 */
export function validateChannelSendSession(input: MatchChannelSendSessionInput): {
  readonly allowed: boolean;         /** 是否放行转发 */
  readonly hubSessionId?: string;    /** 归一化后的 Hub 会话 ID（若携带） */
} {
  const hasSessionId = input.rawSessionId !== undefined && input.rawSessionId !== null;
  if (!hasSessionId) {
    if (input.source === 'relay') return { allowed: false };

    return { allowed: true };
  }
  if (typeof input.rawSessionId !== 'string') return { allowed: false };

  const cleanSid = input.rawSessionId.trim();
  if (input.targetBotId !== undefined) {
    if (!matchesPeerNodeSession({ sessionId: cleanSid, targetBotId: input.targetBotId, nodeId: input.nodeId })) {
      return { allowed: false };
    }
    return { allowed: true, hubSessionId: cleanSid };
  }
  if (cleanSid !== `ses_peer_${input.nodeId}`) return { allowed: false };

  return { allowed: true, hubSessionId: cleanSid };
}

/**
 * 按优先级解析 Spoke 收到 `chat_status` / `chat_reply` 帧时应写入的目标本地会话 ID：
 * 1. Hub 帧内回显的合法 `branchSessionId`；2. 按 `requestId` 匹配的挂起会话；3. 最近会话；4. 默认远程会话。
 * @param input 帧内分支 ID 与本地上下文回退字段。
 * @returns 目标本地会话 ID。
 */
export function resolveSpokeInboundSessionId(input: ResolveSpokeTargetSessionInput): string {
  const fromFrame = normalizeBranchSessionId(input.frameBranchSessionId);
  if (fromFrame !== undefined) return fromFrame;

  if (input.pendingSessionId !== undefined && input.pendingSessionId.trim().length > 0) {
    return input.pendingSessionId.trim();
  }
  if (input.lastRemoteSessionId !== undefined && input.lastRemoteSessionId.trim().length > 0) {
    return input.lastRemoteSessionId.trim();
  }
  return input.defaultRemoteSessionId;
}

/** 解析 Hub 回推 `chat_status` 原始报文中的安全基础字段（供 SpokeClient 复用）。 */
export function parseInboundChatStatusMeta(rawFrame: Record<string, unknown>): {
  readonly requestId: string;                     /** 关联请求 ID */
  readonly statusVal: 'processing' | 'failed';    /** 状态枚举 */
  readonly statusMsg: string;                     /** 轻量中文状态说明 */
  readonly ts: number;                            /** 毫秒时间戳 */
} {
  let requestId = '';
  if (typeof rawFrame.requestId === 'string') {
    requestId = rawFrame.requestId.trim();
  }
  let statusVal: 'processing' | 'failed' = 'processing';
  if (rawFrame.status === 'failed') {
    statusVal = 'failed';
  }
  let statusMsg = '已送达远程，处理中…';
  if (typeof rawFrame.message === 'string' && rawFrame.message.trim().length > 0) {
    statusMsg = rawFrame.message.trim().slice(0, 500);
  }
  let ts = Date.now();
  if (typeof rawFrame.timestamp === 'number' && Number.isFinite(rawFrame.timestamp)) {
    ts = rawFrame.timestamp;
  }
  return { requestId, statusVal, statusMsg, ts };
}

/**
 * Hub 侧友机分支会话映射与 Relay 请求关联存储器（内存有界 LRU + `<nodeDir>/branches.json` 原子持久化）。
 */
export class PeerBranchStore {
  /** nodeId -> (hubSessionId -> branchSessionId) */
  private readonly nodeBranchMaps = new Map<string, Map<string, string>>();
  /** relayMessageId -> { requestId, branchSessionId } */
  private readonly relayMetaByMessageId = new Map<string, RelayBranchMeta>();

  /**
   * 登记一条 `hubSessionId -> branchSessionId` 映射并原子落盘至 `<nodeDir>/branches.json`。
   * @param input 节点目录、节点 ID、Hub 会话 ID 与 Spoke 分支会话 ID。
   */
  recordBranch(input: {
    readonly nodeDir: string;            /** 节点审计根目录 */
    readonly nodeId: string;             /** 友机节点 ID */
    readonly hubSessionId: string;       /** Hub 侧确定性分支会话 ID */
    readonly branchSessionId: string;    /** Spoke 侧原始分支会话 ID */
  }): void {
    const cleanBranch = normalizeBranchSessionId(input.branchSessionId);
    const cleanHubSid = input.hubSessionId.trim();
    if (cleanBranch === undefined || cleanHubSid.length === 0) return;

    const map = this.ensureNodeMapLoaded(input.nodeId, input.nodeDir);
    const prev = map.get(cleanHubSid);
    map.delete(cleanHubSid);
    map.set(cleanHubSid, cleanBranch);
    while (map.size > MAX_BRANCHES_PER_NODE) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      map.delete(oldest);
    }
    if (prev === cleanBranch) return;

    try {
      const record: Record<string, string> = {};
      for (const [k, v] of map.entries()) {
        record[k] = v;
      }
      const filePath = path.join(input.nodeDir, BRANCHES_STORE_FILENAME);
      scaffoldMod.writeFileAtomicSecure(filePath, `${JSON.stringify({ branches: record }, null, 2)}\n`);
    } catch {
      //G 忽略落盘 I/O 异常，内存态映射仍可用且不阻断主消息流。
    }
  }

  /**
   * 按 `hubSessionId` 查询对应的 Spoke `branchSessionId`（内存未命中时自动从 `<nodeDir>/branches.json` 惰性恢复）。
   * @param input 节点目录、节点 ID 与可选 Hub 会话 ID。
   * @returns 匹配的 Spoke 分支会话 ID 或 undefined。
   */
  lookupBranchByHubSession(input: {
    readonly nodeDir: string;          /** 节点审计根目录 */
    readonly nodeId: string;           /** 友机节点 ID */
    readonly hubSessionId?: string;    /** Hub 侧会话 ID */
  }): string | undefined {
    const cleanHubSid = input.hubSessionId?.trim() ?? '';
    if (cleanHubSid.length === 0) return undefined;

    const map = this.ensureNodeMapLoaded(input.nodeId, input.nodeDir);
    return map.get(cleanHubSid);
  }

  /**
   * 登记 Relay 协同消息 ID 到 Spoke `requestId` 及可选 `branchSessionId` 的有界映射。
   * @param input Relay 消息 ID、请求 ID 及可选分支会话 ID。
   */
  rememberRelayMeta(input: {
    readonly relayMessageId: string;      /** Relay 协同消息 ID */
    readonly requestId: string;           /** Spoke chat_send 请求 ID */
    readonly branchSessionId?: string;    /** 可选 Spoke 分支会话 ID */
  }): void {
    const key = input.relayMessageId.trim();
    if (key.length === 0) return;

    this.relayMetaByMessageId.delete(key);
    this.relayMetaByMessageId.set(key, {
      requestId: input.requestId,
      ...(input.branchSessionId !== undefined && { branchSessionId: input.branchSessionId }),
    });
    if (this.relayMetaByMessageId.size > MAX_RELAY_META_ENTRIES) {
      const oldest = this.relayMetaByMessageId.keys().next().value;
      if (oldest !== undefined) {
        this.relayMetaByMessageId.delete(oldest);
      }
    }
  }

  /**
   * 按 Relay 消息 ID 取出并消费关联的 `requestId` 与可选 `branchSessionId`。
   * @param relayMessageId Relay 协同消息 ID。
   * @returns 关联元数据或 undefined。
   */
  consumeRelayMeta(relayMessageId: string): RelayBranchMeta | undefined {
    const key = relayMessageId.trim();
    if (key.length === 0) return undefined;

    const hit = this.relayMetaByMessageId.get(key);
    if (hit !== undefined) {
      this.relayMetaByMessageId.delete(key);
    }
    return hit;
  }

  /** 清空内存态分支与 Relay 关联缓存（服务停机时调用）。 */
  clear(): void {
    this.nodeBranchMaps.clear();
    this.relayMetaByMessageId.clear();
  }

  /**
   * 确保指定节点的分支映射已加载到内存（首次访问时从 `<nodeDir>/branches.json` 读取）。
   * @param nodeId 友机节点 ID。
   * @param nodeDir 节点审计目录。
   * @returns 节点分支映射表。
   */
  private ensureNodeMapLoaded(nodeId: string, nodeDir: string): Map<string, string> {
    const cached = this.nodeBranchMaps.get(nodeId);
    if (cached !== undefined) return cached;

    const loaded = new Map<string, string>();
    const filePath = path.join(nodeDir, BRANCHES_STORE_FILENAME);
    try {
      if (fs.existsSync(filePath)) {
        const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (checks.isRecord(raw) && checks.isRecord(raw.branches)) {
          for (const [hubSid, branchVal] of Object.entries(raw.branches)) {
            const cleanBranch = normalizeBranchSessionId(branchVal);
            if (hubSid.trim().length > 0 && cleanBranch !== undefined) {
              loaded.set(hubSid.trim(), cleanBranch);
            }
          }
        }
      }
    } catch {
      //G 忽略损坏或不可读的分支缓存文件。
    }
    this.nodeBranchMaps.set(nodeId, loaded);
    return loaded;
  }
}
