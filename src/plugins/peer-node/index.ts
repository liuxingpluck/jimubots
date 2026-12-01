/**
 * JimuBots Hub-and-Spoke 远端友机节点互联扩展插件（Cordis Service: `peerNode`）：
 * 1. 对外开放极简两入口：
 *    - `GET /jb-cfg/:code`：未认证一次性/限时限次配置下发，仅返专属 Spoke YAML（无效/过期/耗尽严格 404）；
 *    - `GET /jb-peer/ws`：反向 WebSocket 隧道，严格经 `peer_token` 恒定时间比对认证；
 * 2. 提供受 SEC-01 保护的 Hub 管理员接口（`boss_admin`）、受 `node.workerId` 绑定的收发/远程工具执行接口
 *    （`boss_admin` 或匹配的 `worker_relay`），以及 Spoke 本机控制接口；
 * 3. 无缝桥接 `channel/send` 事件：当外部 AI 经 `POST /api/relay/reply` 回复 `peer:<nodeId>` 来源消息时，
 *    自动推送 `chat_out` 到对应友机 WebSocket 并写入 `<dataDir>/peers/<nodeId>/chat-YYYY-MM-DD.md`。
 */
import * as cordis from 'cordis';
import * as fastifyWebsocketMod from '@fastify/websocket';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type {
  DispatchRemoteBotChatInput,
  DispatchRemoteBotChatResult,
  PeerOwnerInterjectEvent,
  RemotePeerBotProfile,
} from '../../types/PeerNode.ts';
import type { PluginContract } from '../Contract.ts';
import * as scaffoldMod from './ContextScaffold.ts';
import * as hubMod from './HubService.ts';
import * as spokeMod from './SpokeClient.ts';
import * as typesMod from './Types.ts';
import type {
  ExecRemoteToolResult,
  PeerContextIndexSnapshot,
  PeerInviteRecord,
  PeerNodeStatus,
  PeerNodeSummary,
  PeerToolName,
  SpokeMessageEntry,
  SpokeStatusSnapshot,
} from './Types.ts';

export * from './ContextScaffold.ts';
export * from './HubService.ts';
export * from './SpokeClient.ts';
export * from './SpokeToolRunner.ts';
export * from './Types.ts';

/** `peer-node/chat-in` 事件载荷。 */
export interface PeerNodeChatInEvent {
  readonly nodeId: string;       /** 友机节点 ID */
  readonly workerId: string;     /** 路由到的 Worker ID */
  readonly text: string;         /** 消息正文 */
  readonly timestamp: number;    /** 入站毫秒时间戳 */
}

/** `peer-node/chat-out` 事件载荷。 */
export interface PeerNodeChatOutEvent {
  readonly nodeId: string;        /** 目标友机节点 ID */
  readonly text: string;          /** 发出正文 */
  readonly delivered: boolean;    /** 是否已立即经 WS 发送 */
  readonly timestamp: number;     /** 发送毫秒时间戳 */
}

declare module 'cordis' {
  interface Context {
    peerNode: PeerNodeService;  /** Hub-and-Spoke 友机节点互联服务 */
  }
  interface Events {
    'peer-node/chat-in'(payload: PeerNodeChatInEvent): void;      /** 友机入站消息到达事件 */
    'peer-node/chat-out'(payload: PeerNodeChatOutEvent): void;    /** Hub 回复消息下发事件 */
  }
}

/** 插件唯一标识名称。 */
export const name = 'peer-node';

/** 插件语义化版本号。 */
export const version = '0.8.047';

/** Cordis 强依赖声明（等待配置骨架资源就绪）。 */
export const inject = ['resources'] as const;

/** Cordis 可选协同依赖声明（按需等待协同中继、记忆、工作区与机器人服务就绪）。 */
export const optionalInject = ['relay', 'memory', 'workspaces', 'bots', 'tools'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'ext',
    summary: 'Hub-and-Spoke 远端友机节点安全互联、反向 WebSocket 隧道与受控远程工具扩展插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject,
    coreServices: ['resources', 'tools'],
  },
  reads: {
    configKeys: [
      'config.raw.peer_node',
      'config.raw.peerNode',
      'config.raw.peer_node_local_policy',
      'plugins[peer-node].*',
    ],
    envVars: ['*sanitized'],
    tables: [],
    events: ['http/register', 'ready', 'config/reloaded', 'channel/send', 'peer-node/owner-interject'],
  },
  writes: {
    tables: [],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: ['peer-node/chat-in', 'peer-node/chat-out'],
    services: ['peerNode'],
  },
  exits: {
    routes: [
      'GET /jb-cfg/:code',
      'POST /jb-cfg/:code',
      'GET /jb-peer/ws',
      '/api/peer/*',
    ],
    tools: [],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup:
    'ctx.effect 与 Fastify preClose/onClose 幂等调用 peerNode.dispose() 断开 Hub/Spoke 反向 WS 与定时器；路由与 ready 需重启生效。',
} as const satisfies PluginContract;

/** Fastify WebSocket 单客户端终止句柄最小接口。 */
interface WsPreCloseClient {
  terminate?: () => void;    /** 强制中断底层 WebSocket TCP 套接字 */
  close?: () => void;        /** 发送 WebSocket 关闭帧 */
}

/** Fastify WebSocket 服务端扩展句柄最小接口。 */
interface WsPreCloseServer {
  readonly clients?: Iterable<WsPreCloseClient>;    /** 当前已连接 WebSocket 客户端集合 */
  close?: (cb?: () => void) => void;                /** 关闭 WebSocket Server 实例 */
}

/** Fastify preClose 绑定的宿主上下文最小接口。 */
interface WsPreCloseContext {
  readonly websocketServer?: WsPreCloseServer;    /** `@fastify/websocket` 挂载的服务端句柄 */
}

/** Node/Bun HTTP 底层 Server 空闲与全量套接字关停扩展接口。 */
interface RawHttpCloseCtrl {
  closeIdleConnections?: () => void;    /** 立即关闭空闲 HTTP Keep-Alive 套接字 */
  closeAllConnections?: () => void;     /** 立即关闭含升级后遗留句柄在内的全部套接字 */
}

/** HTTP 请求体大小硬上限（512 KiB）。 */
const PEER_ROUTE_BODY_LIMIT = 512 * 1024;

/** WebSocket 单帧最大载荷硬上限（256 KiB，防止内存与事件循环 DoS）。 */
const PEER_WS_MAX_PAYLOAD_BYTES = 256 * 1024;

/** `POST /jb-cfg/:code` 单 IP 速率限制窗口（60 秒）及每窗最大请求数。 */
const INVITE_RATE_WINDOW_MS = 60_000;
const INVITE_RATE_MAX_PER_IP = 25;

/** 禁止缓存与泄露 Referrer 的安全响应头集合（用于 `/jb-cfg/:code`）。 */
const NO_STORE_CFG_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store, max-age=0',
  pragma: 'no-cache',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
};

/** `mountPeerNode` 幂等挂载入参（遵循 `#783`）。 */
export interface MountPeerNodeInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件局部配置对象 */
}

/**
 * 读取 HTTP 请求单值头文本。
 * @param headerValue 原始 Fastify 请求头值。
 * @returns 字符串或 undefined。
 */
function readHeaderText(headerValue: string | string[] | undefined): string | undefined {
  if (typeof headerValue === 'string') return headerValue;
  if (Array.isArray(headerValue)) return headerValue[0];

  return undefined;
}

/**
 * 从未知体字段中读取字符串值，非字符串返回 undefined（杜绝 `@typescript-eslint/no-base-to-string`）。
 * @param rawVal 未知原始字段值。
 * @returns 字符串或 undefined。
 */
function readOptionalString(rawVal: unknown): string | undefined {
  if (typeof rawVal === 'string') return rawVal;

  return undefined;
}

/**
 * 从反向 WebSocket 握手请求中提取 `peer_token`（严格仅接受 `Authorization: Bearer <peer_token>`，禁查询串）。
 * @param req Fastify 请求对象。
 * @returns 提取并裁剪后的令牌文本（无则返回空串）。
 */
function extractPeerWsToken(req: FastifyRequest): string {
  const authHeader = readHeaderText(req.headers.authorization);
  if (authHeader !== undefined && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  return '';
}

/**
 * 从配置快照或插件配置项提取原始 `peer_node` 配置段。
 * @param ctx Cordis 上下文句柄。
 * @param rawPluginConfig 可选插件局部配置。
 * @returns 原始配置对象或 undefined。
 */
function pickEffectivePeerConfigSection(ctx: cordis.Context, rawPluginConfig: unknown): unknown {
  if (checks.isRecord(rawPluginConfig) && rawPluginConfig.mode === 'spoke') return rawPluginConfig;

  const rawYaml = ctx.resources.config.raw;
  if (checks.isRecord(rawYaml)) {
    if (checks.isRecord(rawYaml.peer_node)) return rawYaml.peer_node;
    if (checks.isRecord(rawYaml.peerNode)) return rawYaml.peerNode;
  }
  return rawPluginConfig;
}

/**
 * 从友机本地 `config.yaml` 中提取独占的 `peer_node_local_policy` 策略段。
 * @param ctx Cordis 上下文句柄。
 * @returns 本地策略配置对象或 undefined。
 */
function pickLocalPeerPolicySection(ctx: cordis.Context): unknown {
  const rawYaml = ctx.resources.config.raw;
  if (!checks.isRecord(rawYaml)) return undefined;

  return rawYaml.peer_node_local_policy ?? rawYaml.peerNodeLocalPolicy;
}

/**
 * 从请求上下文推导合理的默认 Hub 公开访问根地址（优先取配置的 `public_base_url`，否则回环默认端口）。
 * @param ctx Cordis 上下文句柄。
 * @param server JimuHttpServer 实例。
 * @returns 归一化基址文本。
 */
function inferRequestBaseUrl(ctx: cordis.Context, server: JimuHttpServer): string {
  const rawYaml = ctx.resources.config.raw;
  if (checks.isRecord(rawYaml) && checks.isRecord(rawYaml.peer_node)) {
    const cfgUrl = rawYaml.peer_node.public_base_url ?? rawYaml.peer_node.publicBaseUrl;
    if (typeof cfgUrl === 'string' && cfgUrl.trim().length > 0) return cfgUrl.trim();
  }
  return `http://127.0.0.1:${String(server.getPort())}`;
}

/**
 * Hub-and-Spoke 友机节点互联统一服务：同时封装 Hub 控制面与 Spoke 反向隧道客户端。
 */
export class PeerNodeService extends cordis.Service {
  readonly hub: hubMod.HubService;                                                        /** Hub 中控节点与反向 WS 管理器 */
  readonly spoke: spokeMod.SpokeClient;                                                   /** Spoke 友机主动出站反向客户端 */
  private readonly rawPluginConfig: unknown;                                              /** 初始化阶段插件局部配置 */
  private readonly inviteIpRate = new Map<string, { count: number; start: number }>();    /** 邀请兑换端点按 IP 限流桶 */

  /**
   * 构造 `peerNode` 服务并挂接 HTTP/WS 路由、Relay 回信桥接及配置热重载监听器。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件局部配置。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'peerNode');
    this.rawPluginConfig = rawConfig;

    const initialSection = pickEffectivePeerConfigSection(ctx, rawConfig);
    const initialLocalPolicy = pickLocalPeerPolicySection(ctx);
    const initialSpokeCfg = spokeMod.resolveSpokeConfigFromSection(initialSection, initialLocalPolicy);
    this.hub = new hubMod.HubService(ctx);
    this.spoke = new spokeMod.SpokeClient(ctx, initialSpokeCfg);

    ctx.on('http/register', async (server: JimuHttpServer) => {
      await this.registerRoutes(server);
    });
    ctx.on('ready', () => {
      this.spoke.start();
    });
    ctx.on('config/reloaded', () => {
      const nextSection = pickEffectivePeerConfigSection(ctx, this.rawPluginConfig);
      const nextLocalPolicy = pickLocalPeerPolicySection(ctx);
      const nextSpokeCfg = spokeMod.resolveSpokeConfigFromSection(nextSection, nextLocalPolicy);
      this.spoke.reconnectWithConfig(nextSpokeCfg);
    });
    ctx.on('channel/send', (payload: unknown) => {
      this.handleChannelSendBridge(payload);
    });
    ctx.on('peer-node/owner-interject', (payload: PeerOwnerInterjectEvent) => {
      this.handleOwnerInterjectBridge(payload);
    });
    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 创建友机节点。
   * @param input 创建节点入参。
   * @returns 脱敏节点摘要。
   */
  createNode(input: hubMod.CreatePeerNodeInput): PeerNodeSummary {
    return this.hub.createNode(input);
  }

  /**
   * 列出全量友机节点摘要。
   * @returns 节点摘要数组。
   */
  listNodes(): PeerNodeSummary[] {
    return this.hub.listNodes();
  }

  /**
   * 查询单个节点 3 目录连续性索引。
   * @param nodeId 目标节点 ID。
   * @returns 紧凑连续性索引快照。
   */
  getNodeContextIndex(nodeId: string): PeerContextIndexSnapshot {
    return this.hub.getNodeContextIndex(nodeId);
  }

  /**
   * 启停或永久吊销友机节点状态。
   * @param nodeId 目标节点 ID。
   * @param status 新节点状态。
   * @param options 可选操作参数（如恢复时轮换令牌）。
   * @returns 更新后节点摘要。
   */
  setNodeStatus(
    nodeId: string,
    status: PeerNodeStatus,
    options?: { readonly rotateToken?: boolean },
  ): PeerNodeSummary {
    return this.hub.setNodeStatus(nodeId, status, options);
  }

  /**
   * 轮换友机节点反向连接凭证，踢下线并吊销旧 `peer_token`。
   * @param nodeId 目标节点 ID。
   * @returns 更新后节点摘要。
   */
  rotateNodeToken(nodeId: string): PeerNodeSummary {
    return this.hub.rotateNodeToken(nodeId);
  }

  /**
   * 创建限时/限次邀请链接。
   * @param input 创建邀请入参。
   * @returns 邀请记录。
   */
  createInvite(input: hubMod.CreatePeerInviteInput): PeerInviteRecord {
    return this.hub.createInvite(input);
  }

  /**
   * 消费邀请码并返回专属 Spoke YAML（无效返回 undefined）。
   * @param code 邀请码字符串。
   * @returns YAML 文本或 undefined。
   */
  consumeInvite(code: string): string | undefined {
    return this.hub.consumeInvite(code);
  }

  /**
   * 向友机节点发送消息。
   * @param input 消息发送入参。
   * @returns 投递结果。
   */
  sendToPeer(input: hubMod.SendToPeerInput): { readonly delivered: boolean; readonly messageId: string } {
    return this.hub.sendToPeer(input);
  }

  /**
   * 远程调用友机沙箱内的受控工具。
   * @param input 远程工具调用入参。
   * @returns 执行结果。
   */
  async execRemoteTool(input: hubMod.ExecRemoteToolInput): Promise<ExecRemoteToolResult> {
    return this.hub.execRemoteTool(input);
  }

  /**
   * 读取友机节点审计与聊天记录。
   * @param nodeId 节点 ID。
   * @param limit 最大返回条数。
   * @returns 审计快照对象。
   */
  getAuditSnapshot(nodeId: string, limit?: number): hubMod.PeerNodeAuditSnapshot {
    return this.hub.getAuditSnapshot(nodeId, limit);
  }

  /**
   * 生成反向代理 Nginx 配置片段。
   * @param publicBaseUrl Hub 公开根地址。
   * @returns Nginx `server {}` 配置字符串。
   */
  buildNginxSnippet(publicBaseUrl?: string): string {
    return this.hub.buildNginxSnippet(publicBaseUrl);
  }

  /**
   * 获取本机 Spoke 运行状态快照。
   * @returns Spoke 状态对象。
   */
  getSpokeStatus(): SpokeStatusSnapshot {
    return this.spoke.getStatus();
  }

  /**
   * 获取本机 Spoke 历史聊天列表。
   * @param limit 最大返回条数。
   * @returns 消息列表。
   */
  getSpokeMessages(limit?: number): readonly SpokeMessageEntry[] {
    return this.spoke.getMessages(limit);
  }

  /**
   * 从 Spoke 本机发送消息至 Hub。
   * @param text 消息正文。
   * @returns 本地持久化条目及发送状态。
   */
  sendSpokeChat(text: string): { readonly message: SpokeMessageEntry; readonly sentOverWs: boolean } {
    return this.spoke.sendChat(text);
  }

  /**
   * 获取本机 Spoke 合成的远程机器人公开摘要（未配置 Spoke 时返回 undefined，供 GET /api/bots 展示）。
   * @returns 远程机器人摘要或 undefined。
   */
  getRemoteBotProfile(): RemotePeerBotProfile | undefined {
    return this.spoke.getRemoteBotProfile();
  }

  /**
   * 通过 Spoke 主聊天框发送一条 Mode A 远程机器人对话消息。
   * @param input 会话 ID、正文、来源标识与可选幂等消息 ID。
   * @returns 本地持久化与 WS 派发结果摘要。
   */
  async dispatchRemoteBotChat(input: DispatchRemoteBotChatInput): Promise<DispatchRemoteBotChatResult> {
    return this.spoke.dispatchRemoteBotChat(input);
  }

  /**
   * 导入邀请 URL 或 YAML 并合并进本机配置后热重连。
   * @param input 导入配置入参。
   * @returns 导入结果摘要。
   */
  async importSpokeConfig(input: spokeMod.ImportSpokeConfigInput): Promise<spokeMod.ImportSpokeConfigResult> {
    return this.spoke.importConfigFromUrlOrYaml(input);
  }

  /**
   * 销毁服务：立即停止 Spoke 连接并释放 Hub 全部 WebSocket 句柄与等待队列。
   */
  dispose(): void {
    this.spoke.stop();
    this.hub.dispose();
  }

  /**
   * 桥接 Cordis `channel/send` 事件：识别由外部 AI 回复给 `peer:<nodeId>` 的回执，
   * 自动推送 `chat_out` 至对应友机并落盘到每日 Markdown 审计日志。
   * @param rawPayload `channel/send` 事件载荷。
   */
  private handleChannelSendBridge(rawPayload: unknown): void {
    if (!checks.isRecord(rawPayload)) return;
    if (typeof rawPayload.toWorker !== 'string' || !rawPayload.toWorker.startsWith('peer:')) return;

    const rawNodeId = rawPayload.toWorker.slice('peer:'.length).trim();
    if (rawNodeId.length === 0) return;

    let text = '';
    if (typeof rawPayload.text === 'string') {
      text = rawPayload.text;
    }
    if (text.trim().length === 0) return;

    const fromWorker = readOptionalString(rawPayload.fromWorker);
    let replyToMessageId: string | undefined;
    if (typeof rawPayload.messageId === 'number' || typeof rawPayload.messageId === 'string') {
      replyToMessageId = String(rawPayload.messageId);
    }
    const requireFromWorker: string = fromWorker ?? '';

    try {
      const nodeSummary = this.hub.getNodeSummary(rawNodeId);
      if (nodeSummary === undefined) return;

      let expectedSessionId = `ses_peer_${rawNodeId}`;
      if (nodeSummary.targetBotId !== undefined) {
        expectedSessionId = hubMod.buildModeAPeerSessionId(nodeSummary.targetBotId, rawNodeId);
      }
      const rawSessionId = rawPayload.sessionId;
      const hasSessionId = rawSessionId !== undefined && rawSessionId !== null;
      if (hasSessionId) {
        if (typeof rawSessionId !== 'string' || rawSessionId.trim() !== expectedSessionId) return;
      }
      if (!hasSessionId && rawPayload.source === 'relay') return;

      if (nodeSummary.targetBotId !== undefined) {
        const relaySvc = this.ctx.get('relay');
        const exclusiveInfo = relaySvc?.getExclusiveHelperInfo(nodeSummary.targetBotId);
        let senderName = nodeSummary.targetBotName ?? '远程助手';
        if (fromWorker !== undefined && fromWorker.trim().length > 0) {
          senderName = fromWorker.trim();
        }
        if (exclusiveInfo !== undefined && exclusiveInfo.workerId === fromWorker) {
          senderName = exclusiveInfo.displayName;
        }
        this.hub.sendChatReplyToPeer({
          nodeId: rawNodeId,
          botId: nodeSummary.targetBotId,
          text,
          sender: 'assistant',
          senderName,
          requireFromWorker,
          replyToMessageId,
          enqueueIfOffline: true,
        });
        return;
      }

      this.hub.sendToPeer({
        nodeId: rawNodeId,
        text,
        fromWorker,
        requireFromWorker,
        replyToMessageId,
        enqueueIfOffline: true,
      });
    } catch {
      //G 节点已被吊销/暂停、不存在或发信 Worker 归属不匹配时静默阻断而不打断主 Relay。
    }
  }

  /**
   * 桥接 Hub 桌面端负责人在 Mode A 隔离会话（`ses_peer_<targetBotId>_<nodeId>`）内的直接插话，
   * 精确推送给对应友机 `chat_reply`（`sender: 'owner'`），绝不串发至其他好友节点。
   * @param payload 负责人插话事件载荷（命中时置 `handled = true`）。
   */
  private handleOwnerInterjectBridge(payload: PeerOwnerInterjectEvent): void {
    const matchedNode = this.hub.resolveNodeForPeerSession(payload.sessionId, payload.botId);
    if (matchedNode === undefined) {
      payload.errorMessage = '远程友机节点未在线、已暂停或已吊销，无法转发消息';
      return;
    }

    try {
      const sent = this.hub.sendChatReplyToPeer({
        nodeId: matchedNode.nodeId,
        botId: matchedNode.targetBotId ?? payload.botId,
        text: payload.text,
        sender: 'owner',
        senderName: payload.senderName || '主机负责人',
        enqueueIfOffline: true,
      });
      payload.handled = true;
      payload.targetNodeId = matchedNode.nodeId;
      payload.delivered = sent.delivered;
    } catch (error: unknown) {
      //G 节点异常时保持未处理状态并回传失败说明，由上游记录失败态（严禁回退触发 AI 推理）。
      let reason = '向友机节点转发消息失败';
      if (error instanceof Error && error.message.trim().length > 0) {
        reason = error.message.trim();
      }
      payload.errorMessage = reason;
    }
  }

  /**
   * 统一鉴权当前 HTTP 请求（兼容 `relay` 独立每节点协同令牌、`server.workerToken` 与 `boss_admin`）。
   * @param server JimuHttpServer 实例。
   * @param request Fastify 请求对象。
   * @returns 含可选 `boundWorkerId` 的完整鉴权上下文。
   */
  private resolveRequestAuth(
    server: JimuHttpServer,
    request: FastifyRequest,
  ): security.AuthContext & { readonly boundWorkerId?: string } {
    const relaySvc = this.ctx.get('relay');
    if (relaySvc !== undefined) return relaySvc.resolveHttpAuth({ server, request });

    return server.getRequestAuth(request);
  }

  /**
   * 核验 `POST /api/peer/nodes/:nodeId/(send|exec)` 调用权限（SEC-01）：
   * 仅放行 `boss_admin`，或与目标节点 `workerId` 精确绑定的专属 `worker_relay` 令牌；
   * 严禁共享 `worker_token` 自报 `workerId` 越权操控任意友机，缺节点与不匹配统一返回 403 且不泄露期望 ID。
   * @param input 包含鉴权上下文、目标节点 ID 与请求体的单对象入参（`#783`）。
   */
  private assertCanOperateNode(input: {
    readonly auth: security.AuthContext & { readonly boundWorkerId?: string };    /** 鉴权上下文 */
    readonly request: FastifyRequest;                                             /** 请求对象 */
    readonly nodeId: string;                                                      /** 目标友机节点 ID */
    readonly bodyWorkerId?: unknown;                                              /** 请求体显式声明 Worker */
  }): void {
    security.requireVerified(input.auth);
    const cleanId = scaffoldMod.validatePeerNodeId(input.nodeId);
    if (input.auth.role === 'boss_admin') return;

    //G 共享 worker_token（无 boundWorkerId）绝不允许通过请求参数自声明 workerId 操控友机节点。
    if (input.auth.role !== 'worker_relay' || input.auth.boundWorkerId === undefined) {
      throw new security.SecurityError('SEC-01', 403, '无权操作该友机节点');
    }

    const nodeSummary = this.hub.getNodeSummary(cleanId);
    if (nodeSummary === undefined || nodeSummary.workerId !== input.auth.boundWorkerId) {
      throw new security.SecurityError('SEC-01', 403, '无权操作该友机节点');
    }

    const headerWorkerId =
      readHeaderText(input.request.headers['x-jimu-worker-id'])
      ?? readHeaderText(input.request.headers['x-worker-id']);
    let providedWorkerId: string | undefined;
    if (typeof input.bodyWorkerId === 'string' && input.bodyWorkerId.trim().length > 0) {
      providedWorkerId = input.bodyWorkerId.trim();
    }
    if (providedWorkerId === undefined && headerWorkerId !== undefined && headerWorkerId.trim().length > 0) {
      providedWorkerId = headerWorkerId.trim();
    }
    if (providedWorkerId !== undefined && providedWorkerId !== input.auth.boundWorkerId) {
      throw new security.SecurityError('SEC-01', 403, '无权操作该友机节点');
    }
  }

  /**
   * 校验单个客户端 IP 调用 `POST /jb-cfg/:code` 兑换邀请链接的速率上限（60 秒最多 25 次）。
   * @param rawIp 客户端源 IP。
   * @returns 允许继续处理返回 true。
   */
  private allowInviteRedeemIp(rawIp: string): boolean {
    const ip = rawIp.trim() || 'unknown';
    const now = Date.now();
    if (this.inviteIpRate.size > 2000) {
      for (const [k, v] of this.inviteIpRate.entries()) {
        if (now - v.start >= INVITE_RATE_WINDOW_MS) {
          this.inviteIpRate.delete(k);
        }
      }
    }
    const cur = this.inviteIpRate.get(ip);
    if (cur === undefined || now - cur.start >= INVITE_RATE_WINDOW_MS) {
      this.inviteIpRate.set(ip, { count: 1, start: now });
      return true;
    }
    if (cur.count >= INVITE_RATE_MAX_PER_IP) return false;

    cur.count += 1;
    return true;
  }

  /**
   * 统一将 `PeerNodeError` 或未预料错误转换为规范 HTTP JSON 错误包。
   * @param error 捕获到的异常对象。
   * @param reply Fastify 响应对象。
   */
  private async sendRouteError(error: unknown, reply: FastifyReply): Promise<void> {
    if (error instanceof security.SecurityError) {
      throw error;
    }
    if (error instanceof typesMod.PeerNodeError) {
      await reply.code(error.statusCode).send({ ok: false, code: error.code, error: error.message });
      return;
    }
    let msg = String(error);
    if (error instanceof Error) {
      msg = error.message;
    }
    await reply.code(500).send({
      ok: false,
      code: 'PEER_NODE_INTERNAL_ERROR',
      error: security.maskInlineSecrets(msg),
    });
  }

  /**
   * 挂接 `@fastify/websocket` 及全套 Hub / Spoke HTTP 与 WebSocket 路由。
   * @param server JimuHttpServer 实例。
   */
  private async registerRoutes(server: JimuHttpServer): Promise<void> {
    const app = server.getFastify();
    if (!app.hasDecorator('websocketServer')) {
      const wsPlugin = fastifyWebsocketMod.default as unknown as (
        instance: unknown,
        opts: unknown,
        next: unknown,
      ) => void;
      await app.register(wsPlugin, {
        options: {
          maxPayload: PEER_WS_MAX_PAYLOAD_BYTES,
        },
        preClose: function handlePeerWsPreClose(this: WsPreCloseContext, done: () => void): void {
          const wsSrv = this.websocketServer;
          if (wsSrv !== undefined && wsSrv.clients !== undefined) {
            for (const client of wsSrv.clients) {
              try {
                client.terminate?.();
              } catch {
                //G 忽略单个已失效 WS 客户端终止异常。
              }
            }
          }
          if (wsSrv !== undefined && typeof wsSrv.close === 'function') {
            wsSrv.close(() => done());
            return;
          }
          done();
        },
      });
    }

    //M 必须在 Fastify preClose 阶段立即释放反向 WS 与升级后套接字，防止 Bun/Fastify close() 挂起。
    app.addHook('preClose', async () => {
      this.dispose();
      const rawServer = app.server as unknown as RawHttpCloseCtrl;
      rawServer.closeIdleConnections?.();
      rawServer.closeAllConnections?.();
    });

    app.addHook('onClose', async () => {
      this.dispose();
    });

    //M 1a. GET /jb-cfg/:code：严格只读安全提示，绝不消耗次数或泄露 peer_token（防链接预览机器人预取盗取凭证）。
    app.get('/jb-cfg/:code', async (_req, reply) => {
      await reply
        .headers(NO_STORE_CFG_HEADERS)
        .code(200)
        .type('text/plain; charset=utf-8')
        .send('Open JimuBots -> 添加外部渠道 Bot and paste this invite link to import.');
    });

    //M 1b. POST /jb-cfg/:code：带 IP 限流与 no-store 响应头的一次性/限次配置消费入口，每次独立签发专属 peer_token。
    app.post('/jb-cfg/:code', { bodyLimit: 4096 }, async (req, reply) => {
      void reply.headers(NO_STORE_CFG_HEADERS);
      if (!this.allowInviteRedeemIp(req.ip)) {
        await reply.code(429).send({
          ok: false,
          code: 'RATE_LIMITED',
          error: '邀请拉取请求过于频繁，请稍后重试',
        });
        return;
      }

      const params = req.params as { readonly code?: string };
      const yamlOut = this.hub.consumeInvite(params.code ?? '');
      if (yamlOut === undefined) {
        await reply.code(404).send({
          ok: false,
          code: 'INVITE_NOT_FOUND',
          error: '邀请链接无效、已过期或已达次数上限',
        });
        return;
      }
      await reply.code(200).type('text/yaml; charset=utf-8').send(yamlOut);
    });

    //M 2. 反向 WebSocket 隧道入口（严禁回环免令牌或 ?token= 查询串，强制核验 Authorization Bearer peer_token 且拒绝浏览器 Origin）。
    app.get(
      '/jb-peer/ws',
      {
        websocket: true,
        preHandler: async (req, reply) => {
          if (req.headers.origin !== undefined) {
            await reply.code(403).send({
              ok: false,
              code: 'SEC-01',
              error: '反向 WebSocket 隧道拒绝浏览器跨站 Origin 握手',
            });
            return;
          }
          const rawToken = extractPeerWsToken(req);
          const authOutcome = this.hub.authenticateWsToken(rawToken);
          if (!authOutcome.ok) {
            let status = 401;
            let code = 'SEC-01';
            let message = '缺少或无效的 peer_token，拒绝 WebSocket 连接';
            if (authOutcome.reason === 'node_inactive') {
              status = 403;
              code = 'NODE_INACTIVE';
              message = '节点已被暂停或吊销，拒绝反向连接';
            }
            await reply.code(status).send({ ok: false, code, error: message });
            return;
          }
          (req as unknown as { peerNodeRecord?: hubMod.AuthenticateWsTokenResult }).peerNodeRecord = authOutcome;
        },
      },
      (socket, req) => {
        const peerSock = socket as unknown as hubMod.PeerSocketLike;
        const cached = (req as unknown as { peerNodeRecord?: hubMod.AuthenticateWsTokenResult }).peerNodeRecord;
        if (cached !== undefined && cached.ok) {
          this.hub.attachSocket(cached.node, peerSock, cached.tokenHash);
          return;
        }
        const fallback = this.hub.authenticateWsToken(extractPeerWsToken(req));
        if (!fallback.ok) {
          peerSock.close(4003, 'Unauthorized');
          return;
        }
        this.hub.attachSocket(fallback.node, peerSock, fallback.tokenHash);
      },
    );

    //M 3. Hub 管理员专用：列出友机节点 / 创建友机节点（SEC-01 `requireBossAdmin`）。
    app.get('/api/peer/nodes', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      return { ok: true, nodes: this.hub.listNodes() };
    });

    app.post('/api/peer/nodes', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        let body: Record<string, unknown> = {};
        if (checks.isRecord(req.body)) {
          body = req.body;
        }
        let allowedTools: readonly PeerToolName[] | undefined;
        if (body.allowedTools !== undefined) {
          allowedTools = body.allowedTools as readonly PeerToolName[];
        }
        const created = this.hub.createNode({
          nodeId: readOptionalString(body.nodeId) ?? '',
          displayName: readOptionalString(body.displayName),
          workerId: readOptionalString(body.workerId),
          targetBotId: readOptionalString(body.targetBotId),
          targetBotName: readOptionalString(body.targetBotName),
          allowedTools,
        });
        await reply.code(201).send({ ok: true, node: created });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    //M 4. Hub 管理员专用：一键启停/吊销熔断开关与令牌轮换。
    app.post('/api/peer/nodes/:nodeId/status', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        const params = req.params as { readonly nodeId?: string };
        let body: Record<string, unknown> = {};
        if (checks.isRecord(req.body)) {
          body = req.body;
        }
        const updated = this.hub.setNodeStatus(params.nodeId ?? '', body.status as PeerNodeStatus, {
          rotateToken: body.rotateToken === true,
        });
        await reply.code(200).send({ ok: true, node: updated });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    app.post('/api/peer/nodes/:nodeId/rotate-token', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        const params = req.params as { readonly nodeId?: string };
        const updated = this.hub.rotateNodeToken(params.nodeId ?? '');
        await reply.code(200).send({ ok: true, node: updated });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    //M 5. Hub 管理员专用：读取友机审计记录（工具调用 + 对话日志）。
    app.get('/api/peer/nodes/:nodeId/audit', async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        const params = req.params as { readonly nodeId?: string };
        let limit = 50;
        if (checks.isRecord(req.query) && typeof req.query.limit === 'string') {
          const parsedNum = Number(req.query.limit);
          if (Number.isFinite(parsedNum)) {
            limit = parsedNum;
          }
        }
        const audit = this.hub.getAuditSnapshot(params.nodeId ?? '', limit);
        await reply.code(200).send({ ok: true, ...audit });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    //M 6. 读取指定友机 3 目录连续性紧凑索引。
    app.get('/api/peer/nodes/:nodeId/context-index', async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        const params = req.params as { readonly nodeId?: string };
        const index = this.hub.getNodeContextIndex(params.nodeId ?? '');
        await reply.code(200).send({ ok: true, index });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    //M 7. Hub 管理员专用：邀请管理与 Nginx 反代片段生成。
    app.get('/api/peer/invites', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      return { ok: true, invites: this.hub.listInvites() };
    });

    app.post('/api/peer/invites', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        let body: Record<string, unknown> = {};
        if (checks.isRecord(req.body)) {
          body = req.body;
        }
        let baseUrl = inferRequestBaseUrl(this.ctx, server);
        if (typeof body.publicBaseUrl === 'string' && body.publicBaseUrl.trim().length > 0) {
          baseUrl = body.publicBaseUrl;
        }
        let ttlHours: number | undefined;
        if (typeof body.ttlHours === 'number') {
          ttlHours = body.ttlHours;
        }
        let maxUses: number | undefined;
        if (typeof body.maxUses === 'number') {
          maxUses = body.maxUses;
        }
        const invite = this.hub.createInvite({
          nodeId: readOptionalString(body.nodeId) ?? '',
          publicBaseUrl: baseUrl,
          targetBotId: readOptionalString(body.targetBotId),
          targetBotName: readOptionalString(body.targetBotName),
          ttlHours,
          maxUses,
        });
        await reply.code(201).send({ ok: true, invite });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    app.post('/api/peer/nodes/:nodeId/invite', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        const params = req.params as { readonly nodeId?: string };
        let body: Record<string, unknown> = {};
        if (checks.isRecord(req.body)) {
          body = req.body;
        }
        let baseUrl = inferRequestBaseUrl(this.ctx, server);
        if (typeof body.publicBaseUrl === 'string' && body.publicBaseUrl.trim().length > 0) {
          baseUrl = body.publicBaseUrl;
        }
        let ttlHours: number | undefined;
        if (typeof body.ttlHours === 'number') {
          ttlHours = body.ttlHours;
        }
        let maxUses: number | undefined;
        if (typeof body.maxUses === 'number') {
          maxUses = body.maxUses;
        }
        const invite = this.hub.createInvite({
          nodeId: params.nodeId ?? '',
          publicBaseUrl: baseUrl,
          targetBotId: readOptionalString(body.targetBotId),
          targetBotName: readOptionalString(body.targetBotName),
          ttlHours,
          maxUses,
        });
        await reply.code(201).send({ ok: true, invite });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    app.get('/api/peer/nginx-snippet', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      let baseUrl: string | undefined;
      if (checks.isRecord(req.query) && typeof req.query.publicBaseUrl === 'string') {
        if (req.query.publicBaseUrl.trim().length > 0) {
          baseUrl = req.query.publicBaseUrl;
        }
      }
      return { ok: true, snippet: this.hub.buildNginxSnippet(baseUrl) };
    });

    //M 8. Hub 收发与远程工具调用（`boss_admin` 或严格绑定 `node.workerId` 的专属 `worker_relay`）。
    app.post('/api/peer/nodes/:nodeId/send', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const params = req.params as { readonly nodeId?: string };
      let body: Record<string, unknown> = {};
      if (checks.isRecord(req.body)) {
        body = req.body;
      }
      const auth = this.resolveRequestAuth(server, req);
      try {
        this.assertCanOperateNode({
          auth,
          request: req,
          nodeId: params.nodeId ?? '',
          bodyWorkerId: body.workerId,
        });
        let fromWorker = auth.boundWorkerId;
        if (auth.role === 'boss_admin') {
          fromWorker = readOptionalString(body.workerId) ?? auth.boundWorkerId;
        }
        const sent = this.hub.sendToPeer({
          nodeId: params.nodeId ?? '',
          text: readOptionalString(body.text) ?? '',
          fromWorker,
          enqueueIfOffline: body.enqueueIfOffline !== false,
        });
        await reply.code(200).send({ ok: true, ...sent });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    app.post('/api/peer/nodes/:nodeId/exec', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const params = req.params as { readonly nodeId?: string };
      let body: Record<string, unknown> = {};
      if (checks.isRecord(req.body)) {
        body = req.body;
      }
      const auth = this.resolveRequestAuth(server, req);
      try {
        this.assertCanOperateNode({
          auth,
          request: req,
          nodeId: params.nodeId ?? '',
          bodyWorkerId: body.workerId,
        });
        let execArgs: Record<string, unknown> = {};
        if (checks.isRecord(body.args)) {
          execArgs = body.args;
        }
        let timeoutMs: number | undefined;
        if (typeof body.timeoutMs === 'number') {
          timeoutMs = body.timeoutMs;
        }
        const result = await this.hub.execRemoteTool({
          nodeId: params.nodeId ?? '',
          tool: body.tool as PeerToolName,
          args: execArgs,
          timeoutMs,
        });
        await reply.code(200).send(result);
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    //M 9. Spoke 友机本地控制面接口（仅 `boss_admin` / 本机回环持有者）。
    app.get('/api/peer/spoke/status', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      return { ok: true, status: this.spoke.getStatus() };
    });

    app.get('/api/peer/spoke/messages', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      let limit = 100;
      if (checks.isRecord(req.query) && typeof req.query.limit === 'string') {
        const parsedNum = Number(req.query.limit);
        if (Number.isFinite(parsedNum)) {
          limit = parsedNum;
        }
      }
      return { ok: true, messages: this.spoke.getMessages(limit) };
    });

    app.get('/api/peer/spoke/context-index', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      return { ok: true, index: this.spoke.getContextIndex() };
    });

    app.post('/api/peer/spoke/send', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        let body: Record<string, unknown> = {};
        if (checks.isRecord(req.body)) {
          body = req.body;
        }
        const sent = this.spoke.sendChat(readOptionalString(body.text) ?? '');
        await reply.code(200).send({ ok: true, ...sent });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });

    app.post('/api/peer/spoke/import-config', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireBossAdmin(auth);
      try {
        let body: Record<string, unknown> = {};
        if (checks.isRecord(req.body)) {
          body = req.body;
        }
        const outcome = await this.spoke.importConfigFromUrlOrYaml({
          inviteUrl: readOptionalString(body.inviteUrl),
          yamlText: readOptionalString(body.yamlText),
          configPath: this.ctx.resources.configPath,
        });
        await reply.code(200).send({ ...outcome, status: this.spoke.getStatus() });
      } catch (err: unknown) {
        await this.sendRouteError(err, reply);
      }
    });
  }
}

/**
 * 幂等挂载 Hub-and-Spoke 友机节点互联服务（已挂载时直接返回）。
 * @param input 包含 Cordis 上下文与可选配置的挂载入参（`#783`）。
 */
export function mountPeerNode(input: MountPeerNodeInput): void {
  if (input.ctx.get('peerNode') !== undefined) return;

  new PeerNodeService(input.ctx, input.rawConfig);
}

/**
 * Cordis 插件标准装配入口：幂等挂载 `peerNode` 服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  mountPeerNode({ ctx, rawConfig });
}
