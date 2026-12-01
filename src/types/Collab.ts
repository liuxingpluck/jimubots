/**
 * 多机与蜂群协同插件（`collab`）跨插件纯类型契约（零运行时代码）：
 * 供 `web-api`、`jev-decision`、`ctlist` 等以 `import type` 引用 Relay 消息、Swarm 状态与 DOM 蒸馏快照类型。
 */

/** 远端协同节点在线状态联合类型。 */
export type RelayWorkerStatus = 'online' | 'stale' | 'offline';

/** 协同消息流向联合类型。 */
export type RelayMessageDirection = 'inbound' | 'peer' | 'outbound';

/** 协同消息处理状态联合类型。 */
export type RelayMessageState = 'pending' | 'replied' | 'closed';

/** 蜂群批次生命周期状态联合类型。 */
export type SwarmBatchStatus = 'running' | 'done' | 'aborted' | 'failed';

/** 蜂群子成员生命周期状态联合类型。 */
export type SwarmMemberStatus = 'pending' | 'running' | 'done' | 'failed' | 'aborted';

/** 工作区读写锁模式联合类型。 */
export type SwarmLockMode = 'readonly' | 'write';

/** 飞书来源协同消息的附加只读上下文元数据。 */
export interface RelayFeishuMeta {
  readonly appId?: string;           /** 来源飞书应用 ID */
  readonly botId?: string;           /** 命中的飞书前台机器人 ID */
  readonly chatId: string;           /** 目标飞书聊天 ID */
  readonly chatType?: string;        /** 聊天场景类型（p2p / group） */
  readonly isOwner?: boolean;        /** 发送者是否命中老板身份 */
  readonly senderOpenId?: string;    /** 发送者飞书 open_id */
  readonly matchedRule?: string;     /** 本条消息命中的五级路由规则标识 */
}

/** `relay.exclusive_bots` 独占机器人绑定的外部 AI 接管身份摘要。 */
export interface RelayExclusiveHelperInfo {
  readonly workerId: string;       /** 目标外部协同节点 workerId（如 WorkerA / WorkerB） */
  readonly displayName: string;    /** 展示名称（如 协作节点 A / 协作节点 B） */
}

/** 经 SEC-03 与 SEC-05 校验后的协同附件元数据记录。 */
export interface RelayAttachmentRecord {
  readonly name: string;         /** 安全相对文件名 */
  readonly mimeType: string;     /** 归一化小写 MIME 类型 */
  readonly sizeBytes: number;    /** 字节大小 */
  readonly sha256: string;       /** 64 位 SHA-256 十六进制摘要 */
  readonly url?: string;         /** 可选经 SEC-05 校验的外部附件地址 */
}

/** 对外暴露的协同消息记录快照。 */
export interface RelayMessageRecord {
  readonly id: number;                                       /** 单调递增整数消息 ID */
  readonly direction: RelayMessageDirection;                 /** 消息流向（inbound | peer | outbound） */
  readonly fromWorker: string;                               /** 发送方节点或来源标识 */
  readonly toWorker: string;                                 /** 目标消费节点 ID */
  readonly sessionId: string | null;                         /** 关联会话 ID（可空） */
  readonly originSessionId: string | null;                   /** 跨机 Session Fork 源会话 ID（可空） */
  readonly forkFromNodeId: string | null;                    /** 跨机 Session Fork 锚点节点 ID（可空） */
  readonly taskId: string | null;                            /** 可选关联任务 ID（可空） */
  readonly hopCount: number;                                 /** 跨中控转发跳数 */
  readonly state: RelayMessageState;                         /** 状态（pending | replied | closed） */
  readonly text: string;                                     /** 经 SEC-02 脱敏的消息正文 */
  readonly replyText: string | null;                         /** 经 SEC-02 脱敏的回执正文（可空） */
  readonly attachments: readonly RelayAttachmentRecord[];    /** 校验通过的附件列表 */
  readonly createdAt: number;                                /** 入队毫秒时间戳 */
  readonly repliedAt: number | null;                         /** 回执或关闭毫秒时间戳（可空） */
  readonly feishuMeta?: RelayFeishuMeta;                     /** 可选飞书来源只读元数据 */
}

/** 输入给 DOM 蒸馏器与决策引擎的单个页面交互节点描述。 */
export interface CompactDomNode {
  readonly id: string;            /** 节点唯一引用标识 */
  readonly role: string;          /** 节点可访问性角色或交互类型 */
  readonly tag?: string;          /** 可选 HTML 标签名 */
  readonly text?: string;         /** 可选节点可见文本 */
  readonly ariaLabel?: string;    /** 可选无障碍标签文本 */
  readonly href?: string;         /** 可选超链接目标地址 */
  readonly disabled?: boolean;    /** 可选节点是否禁用 */
  readonly inputType?: string;    /** 可选输入控件类型（如 text / password） */
}

/** `distillCompactDomSnapshot` 单对象入参（遵循 `#783` 规范）。 */
export interface DistillCompactDomInput {
  readonly url: string;                         /** 当前网页地址 */
  readonly title?: string;                      /** 可选当前网页标题 */
  readonly nodes: readonly CompactDomNode[];    /** 原始页面交互节点列表 */
  readonly maxNodes?: number;                   /** 可选节点数量上限（默认且最大 80） */
  readonly maxTextChars?: number;               /** 可选单字段文本截断长度（默认且最大 120） */
  readonly maxSnapshotChars?: number;           /** 可选总快照字符上限（默认且最大 4000） */
}

/** DOM 蒸馏器输出的结构化紧凑快照结果。 */
export interface DistilledCompactDomSnapshot {
  readonly url: string;                          /** 已脱敏截断的页面地址 */
  readonly title: string;                        /** 已脱敏截断的页面标题 */
  readonly nodes: readonly CompactDomNode[];     /** 过滤脚本噪声并裁剪后的节点列表 */
  readonly validNodeIds: readonly string[];      /** 允许执行交互的节点 ID 白名单 */
  readonly compactText: string;                  /** 带防提示词注入边界声明的紧凑观测文本 */
  readonly domHash: string;                      /** 节点结构 SHA-256 指纹 */
  readonly originalNodeCount: number;            /** 原始输入节点总数 */
  readonly retainedNodeCount: number;            /** 蒸馏后保留节点数 */
  readonly droppedNodeCount: number;             /** 过滤与裁剪丢弃的节点数 */
  readonly truncated: boolean;                   /** 是否触发了节点数或字符长度裁剪 */
}
