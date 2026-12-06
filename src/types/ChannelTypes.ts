/**
 * 积木 AI 渠道扩展服务契约类型（Feishu / WebApi），由 Types.ts 统一重导出。
 */

/** 可选 HTTP 渠道插件（ch_web_api）挂载参数。 */
export interface WebApiMountConfig {
  readonly enabled?: boolean;       /** 是否启用 HTTP 服务（默认 false，由 Serve.js 开启） */
  readonly host?: string;           /** 监听主机地址（默认 127.0.0.1） */
  readonly port?: number;           /** 监听端口（默认 30086，严禁撞 30186） */
  readonly autoListen?: boolean;    /** 是否立即 listen（测试 inject 时可设为 false） */
}

/** 可选飞书渠道插件（ch_feishu）挂载参数。 */
export interface FeishuMountConfig {
  readonly enabled?: boolean;        /** 是否覆盖启用飞书渠道（未传时读取 channels.feishu.enabled） */
  readonly autoConnect?: boolean;    /** 是否立即启动长连接（默认 true，离线测试可传 false） */
  readonly sdkFactory?: unknown;     /** 可选离线 SDK 客户端工厂（仅用于离线探针，不连外网） */
}

/** HTTP 渠道插件（ch_web_api）对外暴露的服务接口。 */
export interface WebApiApi {
  readonly host: string;              /** 实际绑定主机地址 */
  readonly port: number;              /** 实际绑定端口号 */
  readonly baseUrl: string;           /** 完整监听基址 */
  startListening(): Promise<void>;    /** 启动监听：绑定并启动端口监听 */
}

/** 单个飞书应用脱敏运行状态快照。 */
export interface FeishuAppStatus {
  readonly appIdPrefix: string;       /** 脱敏后的应用 ID 前缀 */
  readonly botId: string;             /** 绑定的目标机器人 ID */
  readonly enabled: boolean;          /** 当前应用是否启用 */
  readonly connected: boolean;        /** 长连接是否在线 */
  readonly sdkState?: string;         /** SDK 长连接实时生命周期状态 */
  readonly lastEventAt: number;       /** 最近一次收到飞书事件的毫秒时间戳 */
  readonly processedCount: number;    /** 累计处理消息条数 */
  readonly reconnectCount: number;    /** 累计重连次数 */
  readonly lastError: string;         /** 最近一次脱敏后的连接错误摘要 */
}

/** 飞书渠道总运行状态快照（绝不含 appSecret）。 */
export interface FeishuStatusSnapshot {
  readonly enabled: boolean;                    /** 飞书渠道是否启用 */
  readonly pingTimeoutSec: number;              /** WS 心跳超时秒数 */
  readonly apps: readonly FeishuAppStatus[];    /** 各应用脱敏状态列表 */
}

/** 飞书手动触发重连入参。 */
export interface FeishuReconnectInput {
  readonly appId?: string;    /** 可选指定重连的应用 ID 或前缀（省略则重连全部启用应用） */
}

/** 飞书手动触发重连返回结果。 */
export interface FeishuReconnectResult {
  readonly ok: boolean;                       /** 重连动作是否执行完成 */
  readonly reconnected: readonly string[];    /** 已触发重连的应用脱敏前缀清单 */
  readonly status: FeishuStatusSnapshot;      /** 重连后的脱敏状态快照 */
}

/** 飞书出站发送文本消息入参。 */
export interface FeishuSendTextInput {
  readonly appId?: string;               /** 可选发送应用 ID */
  readonly chatId: string;               /** 目标飞书聊天 ID 或用户 open_id */
  readonly text: string;                 /** 待发送正文（自动分片） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
}

/** 飞书出站发送文本消息回执。 */
export interface FeishuSendTextResult {
  readonly ok: boolean;                      /** 是否发送成功 */
  readonly chunks: readonly string[];        /** 实际切分后的消息分片数组 */
  readonly messageIds: readonly string[];    /** 飞书返回的消息 ID 列表 */
}

/** 飞书渠道插件（ch_feishu）对外暴露的服务接口。 */
export interface FeishuApi {
  status(): FeishuStatusSnapshot;                                             /** 查询脱敏连接状态快照 */
  reconnect(input?: FeishuReconnectInput): Promise<FeishuReconnectResult>;    /** 触发指定或全部应用长连接重连 */
  sendText(input: FeishuSendTextInput): Promise<FeishuSendTextResult>;        /** 发送并自动分片纯文本消息 */
}
