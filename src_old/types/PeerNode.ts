/**
 * 远端友机互联插件（`peer-node`）跨插件纯类型契约（零运行时代码）：
 * 供 `agent-core`、`web-api`、`collab` 等插件以 `import type` 引用远程机器人摘要与跨插件事件载荷。
 */
import type { SessionOwnerMeta } from './AgentCore.ts';

/** 远端友机在 Spoke 侧展示的连接状态摘要。 */
export interface RemotePeerBotStatus {
  readonly connected: boolean;        /** 底层 WebSocket 是否已打开 */
  readonly authenticated: boolean;    /** 是否已完成 Hub auth_ok 认证 */
  readonly nodeId: string;            /** 当前 Spoke 节点 ID */
  readonly hubUrl: string;            /** 目标 Hub 公开基址 */
}

/** Spoke 侧在 GET /api/bots 中合成的远程机器人公开摘要。 */
export interface RemotePeerBotProfile {
  readonly id: string;                              /** 合成远程机器人 ID（remote_<targetBotId>） */
  readonly name: string;                            /** 远程机器人显示名称（如 积木好友助手） */
  readonly model: string;                           /** 远程标识（remote/<nodeId>） */
  readonly workspace: string;                       /** 固定为 remote */
  readonly isRemotePeer: true;                      /** 远程友机机器人强标记 */
  readonly remoteStatus: RemotePeerBotStatus;       /** 实时连接状态摘要 */
}

/** Hub 桌面端负责人向 Mode A 好友会话直接插话的跨插件事件载荷。 */
export interface PeerOwnerInterjectEvent {
  readonly sessionId: string;        /** 目标会话 ID（如 ses_peer_<targetBotId>_<nodeId>） */
  readonly botId: string;            /** 目标机器人 ID */
  readonly text: string;             /** 负责人输入的原始正文 */
  readonly senderName: string;       /** 发送方展示名（默认 主机负责人） */
  handled: boolean;                  /** 若命中有效活跃友机节点则由 peer-node 置为 true */
  targetNodeId?: string;             /** 命中的友机节点 ID */
  delivered?: boolean;               /** 是否已即时经反向 WS 发出 */
  errorMessage?: string;             /** 未命中活跃节点或投递失败时的明确可读原因 */
}

/** Spoke 侧经主聊天框发送远程机器人消息入参（遵循 `#783`）。 */
export interface DispatchRemoteBotChatInput {
  readonly sessionId?: string;          /** 可选本地会话 ID（缺省使用 ses_remote_<targetBotId>） */
  readonly text: string;                /** 用户发送的消息正文 */
  readonly from?: string;               /** 发送方标识 */
  readonly clientMsgId?: string;        /** 可选客户端幂等消息 ID */
  readonly owner?: SessionOwnerMeta;    /** 可选服务端注入的新建会话只读归属元信息 */
}

/** Spoke 侧经主聊天框发送远程机器人消息回执摘要。 */
export interface DispatchRemoteBotChatResult {
  readonly sessionId: string;        /** 本地持久化会话 ID */
  readonly botId: string;            /** 合成远程机器人 ID */
  readonly botName: string;          /** 远程机器人显示名称 */
  readonly messageId: string;        /** 本地持久化消息主键 ID */
  readonly requestId: string;        /** 远程对话关联请求 ID */
  readonly sentOverWs: boolean;      /** 是否已即时经 WS 发送 */
  readonly statusMessage: string;    /** 轻量非流式状态提示文本 */
}
