/**
 * JimuBots Hub-and-Spoke 远端友机节点互联插件（`peer-node`）强类型契约与协议定义：
 * 1. 定义严格受限的 8 项远端友机工具枚举；
 * 2. 定义节点元数据、限时/限次邀请记录、Hub⇄Spoke 反向 WebSocket 帧协议及工具审计记录；
 * 3. 定义 3 目录连续性架构（`soul/SOUL.md`、`memory/MEMORY.md`、`skills/SKILLS.md`）索引结构。
 */

/** 远端友机节点允许执行的安全工具全集（严格锁定 8 项）。 */
export const PEER_TOOL_NAMES = [
  'list_dir',
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'memory_search',
  'memory_save',
  'kb_search',
] as const;

/** 远端友机单工具名称联合类型。 */
export type PeerToolName = (typeof PEER_TOOL_NAMES)[number];

/** 远端友机工具名称校验集合。 */
export const PEER_TOOL_NAME_SET = new Set<string>(PEER_TOOL_NAMES);

/** 默认只读安全友机工具集合（写文件与命令执行必须双侧显式开启）。 */
export const READ_ONLY_PEER_TOOLS: readonly PeerToolName[] = [
  'list_dir',
  'read_file',
  'memory_search',
  'kb_search',
];

/** 友机节点生命周期状态枚举（active 正常 / paused 暂停熔断 / revoked 永久吊销）。 */
export const PEER_NODE_STATUSES = ['active', 'paused', 'revoked'] as const;

/** 友机节点生命周期状态联合类型。 */
export type PeerNodeStatus = (typeof PEER_NODE_STATUSES)[number];

/** 友机节点安全标识校验正则（仅允许字母数字起头的字母/数字/下划线/短横线，最长 64 字符）。 */
export const SAFE_PEER_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

/** 合法邀请码格式校验正则。 */
export const SAFE_INVITE_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/u;

/** 单条友机节点哈希凭证记录（持久化仅存 SHA-256 摘要，绝不留存明文）。 */
export interface PeerNodeCredential {
  readonly id: string;           /** 凭证唯一 ID */
  readonly tokenHash: string;    /** SHA-256 十六进制哈希摘要 */
  readonly createdAt: number;    /** 签发毫秒时间戳 */
  readonly revoked: boolean;     /** 是否已吊销 */
}

/** 友机本地自我保护策略（由友机 `config.yaml` 中 `peer_node_local_policy` 独占控制，导入永不覆盖）。 */
export interface PeerNodeLocalPolicy {
  readonly allowTools: readonly PeerToolName[];    /** 友机本地允许工具白名单 */
  readonly allowRunCommand: boolean;               /** 是否在友机本地显式开启 run_command */
  readonly kbDirs?: readonly string[];             /** 可选限定知识库检索子目录清单 */
}

/** 内部持久化的友机节点完整记录（凭证以 SHA-256 哈希保存，兼容旧版字段）。 */
export interface PeerNodeRecord {
  readonly nodeId: string;                                  /** 友机节点唯一 ID（如 friend-alpha） */
  readonly displayName: string;                             /** 友机展示名称 */
  readonly workerId: string;                                /** Hub 侧绑定的外部协同 Worker ID */
  readonly targetBotId?: string;                            /** Hub 侧强绑定的目标机器人 ID（Mode A 固定路由，防越权跳 Bot） */
  readonly targetBotName?: string;                          /** Hub 侧强绑定的目标机器人展示名 */
  readonly peerToken: string;                               /** 兼容保留字段（新记录置空，明文不落盘） */
  readonly credentials?: readonly PeerNodeCredential[];     /** 哈希化独立凭证列表（支持单次吊销与轮换） */
  readonly status: PeerNodeStatus;                          /** 当前启停状态（active / paused / revoked） */
  readonly allowedTools: readonly PeerToolName[];           /** 该友机授权开放的工具白名单 */
  readonly createdAt: number;                               /** 创建毫秒时间戳 */
  readonly updatedAt: number;                               /** 最近更新毫秒时间戳 */
  readonly lastSeenAt: number | null;                       /** 最近活跃心跳/连接毫秒时间戳 */
}

/** 对外管理列表与 API 返回的安全友机节点摘要（绝不暴露 `peerToken` 明文）。 */
export interface PeerNodeSummary {
  readonly nodeId: string;                           /** 友机节点唯一 ID */
  readonly displayName: string;                      /** 友机展示名称 */
  readonly workerId: string;                         /** 绑定的外部协同 Worker ID */
  readonly targetBotId?: string;                     /** 可选强绑定的目标机器人 ID */
  readonly targetBotName?: string;                   /** 可选强绑定的目标机器人展示名 */
  readonly status: PeerNodeStatus;                   /** 当前状态（active / paused / revoked） */
  readonly allowedTools: readonly PeerToolName[];    /** 授权开放工具清单 */
  readonly createdAt: number;                        /** 创建毫秒时间戳 */
  readonly updatedAt: number;                        /** 更新毫秒时间戳 */
  readonly lastSeenAt: number | null;                /** 最近心跳或连接毫秒时间戳 */
  readonly online: boolean;                          /** 反向 WebSocket 是否处于在线连接态 */
  readonly queuedMessages: number;                   /** 离线待投递 `chat_out` 队列积压条数 */
}

/** 限时/限次友机配置邀请记录。 */
export interface PeerInviteRecord {
  readonly code: string;              /** 32 位以上加密随机一次性邀请码 */
  readonly nodeId: string;            /** 目标友机节点 ID */
  readonly targetBotId?: string;      /** 可选邀请携带的目标机器人 ID */
  readonly targetBotName?: string;    /** 可选邀请携带的目标机器人展示名 */
  readonly publicBaseUrl: string;     /** 对外暴露的 Hub 公开访问根地址 */
  readonly inviteUrl: string;         /** 完整可分享的一键导入链接 */
  readonly expiresAt: number;         /** 失效截止毫秒时间戳 */
  readonly maxUses: number;           /** 最大允许消费次数上限 */
  readonly usedCount: number;         /** 已成功消费次数 */
  readonly revoked: boolean;          /** 是否已被手工吊销 */
  readonly createdAt: number;         /** 创建毫秒时间戳 */
}

/** 反向 WebSocket 握手认证通过回执帧。 */
export interface PeerWsAuthOkFrame {
  readonly type: 'auth_ok';                          /** 帧类型标识 */
  readonly nodeId: string;                           /** 已核验的节点 ID */
  readonly displayName: string;                      /** 节点展示名 */
  readonly allowedTools: readonly PeerToolName[];    /** Hub 侧下发的允许工具白名单 */
  readonly targetBotId?: string;                     /** 可选 Hub 强绑定的目标机器人 ID */
  readonly targetBotName?: string;                   /** 可选 Hub 强绑定的目标机器人展示名 */
  readonly serverTime: number;                       /** 服务端毫秒时间戳 */
}

/** 心跳探测请求帧（Spoke ⇄ Hub）。 */
export interface PeerWsPingFrame {
  readonly type: 'ping';    /** 心跳探测帧类型 */
  readonly ts: number;      /** 发送时间戳 */
}

/** 心跳响应帧（Hub ⇄ Spoke）。 */
export interface PeerWsPongFrame {
  readonly type: 'pong';    /** 心跳回应帧类型 */
  readonly ts: number;      /** 原样回显的心跳时间戳 */
}

/** 友机本地发往 Hub 的对话入站帧（Spoke → Hub）。 */
export interface PeerWsChatInFrame {
  readonly type: 'chat_in';      /** 帧类型标识 */
  readonly id: string;           /** 消息唯一 ID */
  readonly text: string;         /** 对话正文 */
  readonly timestamp: number;    /** 发送毫秒时间戳 */
}

/** Hub 推往友机的 AI 回复出站帧（Hub → Spoke）。 */
export interface PeerWsChatOutFrame {
  readonly type: 'chat_out';             /** 帧类型标识 */
  readonly id: string;                   /** 消息唯一 ID */
  readonly text: string;                 /** AI 回复正文 */
  readonly timestamp: number;            /** 发出毫秒时间戳 */
  readonly fromWorker?: string;          /** 可选产生回复的 Worker ID */
  readonly replyToMessageId?: string;    /** 可选关联的原协同消息 ID */
}

/** Hub 下发给 Spoke 的受控远程工具执行请求帧（Hub → Spoke）。 */
export interface PeerWsToolReqFrame {
  readonly type: 'tool_req';                     /** 帧类型标识 */
  readonly callId: string;                       /** 单次工具调用唯一追踪 ID */
  readonly tool: PeerToolName;                   /** 请求执行的工具名称 */
  readonly args: Record<string, unknown>;        /** 工具调用参数对象 */
  readonly timeoutMs: number;                    /** 允许执行的超时毫秒数 */
}

/** Hub 下发给 Spoke 的远程工具执行取消帧（Hub → Spoke）。 */
export interface PeerWsToolCancelFrame {
  readonly type: 'tool_cancel';    /** 帧类型标识 */
  readonly callId: string;         /** 待中止的工具调用追踪 ID */
  readonly reason?: string;        /** 可选取消原因说明 */
}

/** Spoke 回传给 Hub 的远程工具执行结果帧（Spoke → Hub）。 */
export interface PeerWsToolResFrame {
  readonly type: 'tool_res';       /** 帧类型标识 */
  readonly callId: string;         /** 匹配的调用追踪 ID */
  readonly tool: PeerToolName;     /** 实际执行的工具名称 */
  readonly ok: boolean;            /** 是否执行成功 */
  readonly output: string;         /** 脱敏/截断后的执行结果文本 */
  readonly error?: string;         /** 可选失败原因说明 */
  readonly durationMs: number;     /** 本地执行耗时毫秒数 */
  readonly truncated?: boolean;    /** 输出是否发生截断 */
}

/** 友机主聊天框发往 Hub 的 Mode A 对话请求帧（Spoke → Hub）。 */
export interface PeerWsChatSendFrame {
  readonly type: 'chat_send';           /** 帧类型标识 */
  readonly requestId: string;           /** 请求唯一追踪 ID */
  readonly text: string;                /** 好友发送的消息正文 */
  readonly timestamp: number;           /** 发送毫秒时间戳 */
  readonly sessionId?: string;          /** Spoke 本地会话 ID（兼容旧版诊断字段） */
  readonly branchSessionId?: string;    /** 可选 Spoke 本地分支会话 ID（Hub 侧映射为 ses_peer_<bot>_<node>_b<hash8>） */
  readonly botId?: string;              /** 仅作诊断字段，Hub 侧绝对不信任并强制使用节点强绑定的 targetBotId */
}

/** Hub 回推给友机的非流式处理状态帧（Hub → Spoke）。 */
export interface PeerWsChatStatusFrame {
  readonly type: 'chat_status';                  /** 帧类型标识 */
  readonly requestId: string;                    /** 关联请求追踪 ID */
  readonly status: 'processing' | 'failed';      /** 状态枚举（处理中 / 失败） */
  readonly message: string;                      /** 轻量中文状态说明（如「已送达远程，处理中…」） */
  readonly botId?: string;                       /** Hub 侧实际路由的目标机器人 ID */
  readonly branchSessionId?: string;             /** 可选回显的 Spoke 分支会话 ID */
  readonly timestamp: number;                    /** 状态生成毫秒时间戳 */
}

/** Hub 回推给友机的完整终态回复帧（Hub → Spoke，支持 AI 回复与负责人随时插话）。 */
export interface PeerWsChatReplyFrame {
  readonly type: 'chat_reply';               /** 帧类型标识 */
  readonly id: string;                       /** 唯一消息 ID（用于断线重连去重） */
  readonly requestId?: string;               /** 可选关联的原 chat_send 请求 ID */
  readonly botId: string;                    /** Hub 侧目标机器人 ID */
  readonly branchSessionId?: string;         /** 可选回显的 Spoke 分支会话 ID（用于精准投递对应本地分支） */
  readonly text: string;                     /** 完整回复正文 */
  readonly sender: 'assistant' | 'owner';    /** 回复者身份（assistant=AI 助手 / owner=主机负责人） */
  readonly senderName: string;               /** 回复者展示名称 */
  readonly timestamp: number;                /** 生成毫秒时间戳 */
  readonly replyToMessageId?: string;        /** 可选关联协同消息 ID */
}

/** Hub ⇄ Spoke 反向 WebSocket 全量通信帧联合类型。 */
export type PeerWsFrame =
  | PeerWsAuthOkFrame
  | PeerWsPingFrame
  | PeerWsPongFrame
  | PeerWsChatInFrame
  | PeerWsChatOutFrame
  | PeerWsChatSendFrame
  | PeerWsChatStatusFrame
  | PeerWsChatReplyFrame
  | PeerWsToolReqFrame
  | PeerWsToolCancelFrame
  | PeerWsToolResFrame;

/** Hub 侧远程工具调用审计落盘条目（写入 `<dataDir>/peers/<nodeId>/audit-tools.jsonl`）。 */
export interface PeerToolAuditEntry {
  readonly timestamp: string;                /** ISO-8601 UTC 时间戳 */
  readonly ts: number;                       /** 毫秒时间戳 */
  readonly callId: string;                   /** 调用唯一追踪 ID */
  readonly nodeId: string;                   /** 目标友机节点 ID */
  readonly tool: PeerToolName;               /** 执行的工具名称 */
  readonly args: Record<string, unknown>;    /** 经 SEC-02 脱敏后的入参快照 */
  readonly ok: boolean;                      /** 执行是否成功 */
  readonly durationMs: number;               /** 往返耗时毫秒数 */
  readonly outputSnippet: string;            /** 经 SEC-02 脱敏并截断的结果摘要 */
  readonly error?: string;                   /** 可选错误描述 */
}

/** 写入或解析 Spoke 配置段（`config.yaml` 中 `peer_node:` 节）结构。 */
export interface PeerNodeSpokeYamlConfig {
  readonly mode: 'spoke';                             /** 固定为 Spoke 友机模式 */
  readonly hub_url: string;                           /** Hub 公开地址或 WS 基址 */
  readonly node_id: string;                           /** Hub 分配的节点 ID */
  readonly peer_token: string;                        /** Hub 签发的反向 WS 专属凭证 */
  readonly allowed_tools: readonly PeerToolName[];    /** 允许被远端调用的本地工具白名单 */
  readonly target_bot_id?: string;                    /** 可选 Hub 绑定的目标机器人 ID */
  readonly target_bot_name?: string;                  /** 可选 Hub 绑定的目标机器人显示名称 */
  readonly workspace_root?: string;                   /** 可选本地覆盖的授权工作区相对或绝对路径 */
}

/** Spoke 本地对话缓存与持久化的单条消息记录。 */
export interface SpokeMessageEntry {
  readonly id: string;                           /** 消息唯一 ID */
  readonly direction: 'outbound' | 'inbound';    /** outbound=本地发出给Hub / inbound=Hub AI回复 */
  readonly text: string;                         /** 消息文本 */
  readonly timestamp: number;                    /** 毫秒时间戳 */
  readonly delivered: boolean;                   /** 是否已成功投递或接收 */
  readonly fromWorker?: string;                  /** 可选 AI 回复来源 Worker ID */
  readonly replyToMessageId?: string;            /** 可选关联协同消息 ID */
}

/** 3 目录连续性架构（`soul/` + `memory/` + `skills/`）紧凑索引快照。 */
export interface PeerContextIndexSnapshot {
  readonly scope: 'hub' | 'spoke';            /** 所属端侧标识 */
  readonly nodeId: string;                    /** 关联节点 ID */
  readonly rootDir: string;                   /** 节点连续性根目录 */
  readonly soulSummary: string;               /** `soul/SOUL.md` 紧凑内容 */
  readonly memoryIndex: string;               /** `memory/MEMORY.md` 紧凑滚动索引 */
  readonly skillsIndex: string;               /** `skills/SKILLS.md` 紧凑技能目录 */
  readonly memoryFiles: readonly string[];    /** `memory/` 下所有按需检索 Markdown 文件名列表 */
  readonly skillFiles: readonly string[];     /** `skills/` 下所有按需检索技能文件列表 */
}

/** 远程工具执行返回结构（`execRemoteTool` 与 `POST /api/peer/nodes/:nodeId/exec`）。 */
export interface ExecRemoteToolResult {
  readonly ok: boolean;            /** 工具执行成功标志 */
  readonly callId: string;         /** 调用追踪 ID */
  readonly nodeId: string;         /** 目标友机节点 ID */
  readonly tool: PeerToolName;     /** 执行的工具名称 */
  readonly output: string;         /** 输出结果文本 */
  readonly error?: string;         /** 可选失败说明 */
  readonly durationMs: number;     /** 往返耗时毫秒数 */
  readonly truncated?: boolean;    /** 输出是否发生截断 */
}

/** Spoke 客户端运行态状态快照。 */
export interface SpokeStatusSnapshot {
  readonly configured: boolean;                      /** 是否已配置有效 Spoke 凭据 */
  readonly mode: 'spoke' | 'unconfigured';           /** 当前运行模式 */
  readonly nodeId: string;                           /** 当前节点 ID（未配置为空串） */
  readonly hubUrl: string;                           /** 目标 Hub 地址（未配置为空串） */
  readonly targetBotId?: string;                     /** 可选 Hub 绑定的目标机器人 ID */
  readonly targetBotName?: string;                   /** 可选 Hub 绑定的目标机器人展示名 */
  readonly remoteBotId?: string;                     /** 可选在本地侧栏合成的远程机器人 ID（remote_<targetBotId>） */
  readonly connected: boolean;                       /** 底层 WS 是否已打开 */
  readonly authenticated: boolean;                   /** 是否已收到 Hub `auth_ok` 握手确认 */
  readonly reconnectAttempts: number;                /** 连续重连尝试次数 */
  readonly allowedTools: readonly PeerToolName[];    /** 当前本地放行的工具白名单 */
  readonly workspaceRoot: string;                    /** 当前本地工作区根目录 */
  readonly lastConnectedAt: number | null;           /** 最近成功认证毫秒时间戳 */
  readonly lastError: string;                        /** 最近一次连接错误信息（脱敏后） */
  readonly queuedOutboundCount: number;              /** 断线待发队列消息条数 */
}

/** `peer-node` 插件统一业务异常（映射结构化 HTTP 状态码与错误码）。 */
export class PeerNodeError extends Error {
  readonly statusCode: number;    /** 建议 HTTP 响应状态码 */
  readonly code: string;          /** 结构化业务错误码 */

  /**
   * 构造带有 HTTP 状态码与业务错误码的 `PeerNodeError`。
   * @param statusCode HTTP 状态码。
   * @param code 业务错误码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'PeerNodeError';
    this.statusCode = statusCode;
    this.code = code;
  }
}
