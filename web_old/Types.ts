/** JimuBots 主聊天与控制台网页前端强类型契约（与服务端全量 REST / SSE 接口对齐）。 */

/** 内置主题标识枚举（默认 dark）。 */
export type BuiltinThemeId = 'dark' | 'claude-warm' | 'eyecare-green' | 'pure-white';

/** 前端主题模式枚举（兼容历史 `'light'` 与自定义主题插件标识）。 */
export type ChatThemeMode = BuiltinThemeId | 'light' | (string & {});

/** 桌面壳 Windows DWM 毛玻璃材质模式枚举。 */
export type ShellBackdropMode = 'none' | 'mica' | 'acrylic' | 'tabbed';

/** 主题定义描述（内置 4 套主题与自定义主题插件共用）。 */
export interface ThemeDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly scheme: 'dark' | 'light';
  readonly previewBg: string;
  readonly previewSurface: string;
  readonly previewAccent: string;
  readonly previewText: string;
  readonly defaultBackdrop: ShellBackdropMode;
  readonly allowGlass: boolean;
  readonly builtin: boolean;
  readonly cssVars?: Readonly<Record<string, string>>;
}

/** 第三方主题插件注册入参（window.jimubotsTheme.registerTheme）。 */
export interface CustomThemeRegistration {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly scheme: 'dark' | 'light';
  readonly previewBg?: string;
  readonly previewSurface?: string;
  readonly previewAccent?: string;
  readonly previewText?: string;
  readonly defaultBackdrop?: ShellBackdropMode;
  readonly allowGlass?: boolean;
  readonly cssVars: Readonly<Record<string, string>>;
}

/** 当前激活的主题与毛玻璃状态快照。 */
export interface ThemePreferenceState {
  readonly theme: string;
  readonly glass: boolean;
  readonly desiredBackdrop: ShellBackdropMode;
  readonly activeNativeBackdrop: ShellBackdropMode;
}

/** 机器人自定义图标预设条目。 */
export interface BotAvatarPreset {
  readonly key: string;
  readonly emoji: string;
  readonly label: string;
}

/** 会话类型枚举（前台即时对话 / 后台深度异步 / 受限访客隔离）。 */
export type BotSessionKind = 'front' | 'background' | 'guest';

/** 模型思考强度枚举（与后端 ThinkingEffort 对齐）。 */
export type ThinkingEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** 会话运行状态枚举（与后端 SessionState 对齐）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed';

/** 托管外部程序运行状态枚举（与后端 ProgramRuntimeStatus 对齐）。 */
export type ProgramRuntimeStatus = 'unknown' | 'stopped' | 'starting' | 'running' | 'unhealthy' | 'failed';

/** 托管外部程序管理模式枚举（managed 自托管生命周期 / external_probe 外部进程探活纳管）。 */
export type ProgramMode = 'managed' | 'external_probe';

/** 托管外部程序窗口打开模式枚举。 */
export type ProgramWindowMode = 'embedded' | 'detachable' | 'external';

/** 主界面右侧栏停靠/覆盖显示模式枚举。 */
export type ShellColumnMode = 'dock' | 'overlay';

/** 主界面 Bots 四栏拖拽宽度与停靠模式持久化配置。 */
export interface ShellColumnPrefs {
  readonly leftWidth: number;             /** 中间左栏（机器人与会话）宽度（px） */
  readonly rightWidth: number;            /** 最右栏（工作台/关联面板）宽度（px） */
  readonly rightMode: ShellColumnMode;    /** 用户显式选择的右栏模式（dock / overlay） */
}

/** 前端主模式枚举（Bots 对话 / 任务清单 / Workspace 工作区 / 架构教程）。 */
export type PrimaryConsoleMode = 'bots' | 'tasks' | 'workspace' | 'tutorial';

/** GET /api/health 后端健康探针响应。 */
export interface HealthResponse {
  readonly ok: boolean;               /** 服务健康探针标记 */
  readonly project: string;           /** 项目标识名 */
  readonly engine: string;            /** HTTP 服务引擎类型 */
  readonly sourceDir: string;         /** 源码目录位置 */
  readonly dataDirName: string;       /** 数据目录名称 */
  readonly port: number;              /** 实际绑定端口 */
  readonly version: string;           /** 平台内核版本号 */
  readonly shellVersion?: string;     /** 托管桌面壳子版本号（可选） */
}

/** 独占机器人被外部 AI 接管时的展示摘要（由 GET /api/bots 下发）。 */
export interface BotExclusiveHelperInfo {
  readonly workerId: string;       /** 目标外部协同节点 workerId（如 WorkerA / WorkerB） */
  readonly displayName: string;    /** 展示名称（如 协作节点 A / 协作节点 B） */
}

/** Spoke 侧合成远程机器人实时连接状态摘要（由 GET /api/bots 下发）。 */
export interface RemotePeerBotStatus {
  readonly connected: boolean;        /** 底层反向 WS 是否已打开 */
  readonly authenticated: boolean;    /** 是否已通过 Hub 认证 */
  readonly nodeId: string;            /** 当前 Spoke 节点 ID */
  readonly hubUrl: string;            /** 目标 Hub 公开基址 */
}

/** 机器人公开摘要（由 GET /api/bots 动态下发）。 */
export interface BotProfile {
  readonly id: string;                                  /** 机器人配置唯一 ID */
  readonly name: string;                                /** 机器人显示名称 */
  readonly model: string;                               /** 默认使用的模型标识 */
  readonly workspace: string;                           /** 绑定的工作区名称 */
  readonly exclusiveHelper?: BotExclusiveHelperInfo;    /** 可选外部 AI 独占接管信息 */
  readonly isRemotePeer?: boolean;                      /** 可选远程友机机器人标记 */
  readonly remoteStatus?: RemotePeerBotStatus;          /** 可选远程友机实时连接状态 */
}

/** 模型发起的单个工具调用结构。 */
export interface ToolCall {
  readonly id: string;                            /** 工具调用唯一 ID */
  readonly name: string;                          /** 工具名称 */
  readonly arguments: Record<string, unknown>;    /** 工具输入参数对象 */
}

/** 聊天输入与消息流共享的图片/文件附件结构（与后端 ChatAttachment 严格对齐）。 */
export interface ChatAttachment {
  readonly id: string;               /** 附件本地唯一 ID */
  readonly name: string;             /** 文件名（如 screenshot-194501.png） */
  readonly mimeType: string;         /** MIME 类型（image/png 等） */
  readonly size: number;             /** 字节大小 */
  readonly kind: 'image' | 'file';   /** 附件类别 */
  readonly dataUrl?: string;         /** 图片压缩/原始 Data URL（≤4MB） */
  readonly textPreview?: string;     /** 文本文件截断内容预览（≤32KB，供模型读取） */
}

/** 会话持久化轨迹中的单条原始消息。 */
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult';       /** 消息发送角色 */
  readonly text: string;                                    /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCall[];                 /** 助手发起的工具调用列表 */
  readonly toolCallId?: string;                             /** 工具结果关联的调用 ID */
  readonly isError?: boolean;                               /** 工具执行是否报错 */
  readonly timestamp: number;                               /** 消息写入毫秒时间戳 */
  readonly channel?: string;                                /** 可选消息入站渠道标识（如 feishu / http） */
  readonly from?: string;                                   /** 可选消息发送方标识（如 feishu:ou_xxx / web-ui） */
  readonly attachments?: readonly ChatAttachment[];         /** 可选随消息发送的图片或文件附件列表 */
  readonly messageId?: string;                              /** 可选服务端 messages 表主键 ID */
  readonly clientMsgId?: string;                            /** 可选前端乐观气泡幂等消息 ID */
}

/** 单条工具调用与执行结果摘要。 */
export interface ToolExecutionRecord {
  readonly callId: string;                        /** 工具调用唯一 ID */
  readonly name: string;                          /** 被调用的工具名称 */
  readonly arguments: Record<string, unknown>;    /** 传入工具的参数对象 */
  readonly output: string;                        /** 工具执行返回文本 */
  readonly isError: boolean;                      /** 工具执行是否失败 */
}

/** POST /api/message 与 POST /api/message/async 发送消息请求体。 */
export interface SendMessagePayload {
  readonly text: string;                                /** 用户输入的消息内容（仅发附件时可为空串） */
  readonly bot?: string;                                /** 目标机器人 ID 或名称 */
  readonly from?: string;                               /** 消息发送方标识 */
  readonly workspace?: string;                          /** 可选覆盖工作区名称 */
  readonly sessionId?: string;                          /** 续聊所属会话 ID */
  readonly kind?: BotSessionKind;                       /** 可选会话类型（front / background） */
  readonly taskId?: string;                             /** 可选关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;             /** 可选思考强度要求 */
  readonly model?: string;                              /** 可选本轮临时覆盖的模型标识（如 provider/model） */
  readonly attachments?: readonly ChatAttachment[];     /** 可选随消息发送的图片或文件附件列表 */
  readonly debug?: boolean;                             /** 可选单轮开启 #调试 全链路事件轨迹录制 */
  readonly traceEnabled?: boolean;                      /** 可选新建空白会话首轮即持久化开启调试录制 */
  readonly clientMsgId?: string;                        /** 可选客户端幂等消息 ID（防网络重试重复执行） */
}

/** POST /api/message 返回结果。 */
export interface SendMessageResponse {
  readonly ok: boolean;                                    /** 本轮是否正常完成 */
  readonly messageId: string;                              /** 本轮消息持久化 ID */
  readonly sessionId: string;                              /** 所属会话 ID */
  readonly turnNodeId?: string;                            /** 本轮完结可寻址节点 ID */
  readonly bot: string;                                    /** 实际处理的机器人名称 */
  readonly reply: string;                                  /** 机器人最终回复或失败摘要 */
  readonly status: SessionState;                           /** 会话结束状态 */
  readonly steps: number;                                  /** 本会话累计推理步数 */
  readonly toolRecords: readonly ToolExecutionRecord[];    /** 本轮产生的工具调用明细 */
}

/** POST /api/message/async 异步受理返回结果（HTTP 202 Accepted）。 */
export interface SendMessageAsyncResponse {
  readonly ok: boolean;             /** 异步受理成功标记 */
  readonly accepted: boolean;       /** 已进入后台异步执行标记 */
  readonly duplicate?: boolean;     /** 是否命中已有 clientMsgId 幂等去重 */
  readonly sessionId: string;       /** 所属会话唯一 ID */
  readonly botId: string;           /** 实际受理机器人 ID */
  readonly botName: string;         /** 实际受理机器人显示名 */
  readonly status: SessionState;    /** 初始执行状态（running） */
  readonly messageId?: string;      /** 预分配服务端消息 ID */
  readonly queueItemId?: number;    /** 持久化队列项主键 ID */
  readonly queueStatus?: string;    /** 队列项状态（pending / processing / done / dead / cancelled） */
  readonly position?: number;       /** 同会话排队位次（0 表示队首） */
}

/** GET /api/sessions/:id 返回的持久化会话完整记录。 */
export interface StoredSessionRecord {
  readonly id: string;                               /** 会话主键 ID */
  readonly botId: string;                            /** 机器人 ID */
  readonly botName: string;                          /** 机器人名称 */
  readonly workspace: string;                        /** 绑定工作区名称 */
  readonly model: string;                            /** 使用的模型标识 */
  readonly state: SessionState;                      /** 会话当前状态 */
  readonly steps: number;                            /** 累计推理步数 */
  readonly reply: string;                            /** 最近一轮回复或终止摘要 */
  readonly transcript: readonly SessionMessage[];    /** 反序列化后的完整消息轨迹 */
  readonly meta: Record<string, unknown>;            /** 插件写入的扩展元数据 */
  readonly kind?: BotSessionKind;                    /** 会话类型（front / background） */
  readonly channel?: string;                         /** 可选会话所属外部渠道标识（如 feishu） */
  readonly originSessionId?: string;                 /** 最初源会话 ID（非分叉为空串） */
  readonly forkFromNodeId?: string;                  /** 分叉来源锚点节点 ID */
  readonly taskId?: string;                          /** 可选关联任务 ID */
  readonly maxThinkingEffort?: ThinkingEffort;       /** 当前会话生效思考强度上限 */
  readonly createdAt: number;                        /** 创建毫秒时间戳 */
  readonly updatedAt: number;                        /** 最近更新毫秒时间戳 */
}

/** 会话正在等待外部协同 AI 回信的挂起态元数据（来自 session.meta.relayPending）。 */
export interface RelayPendingMeta {
  readonly workerId: string;                    /** 目标外部协同节点 ID（如 WorkerA / WorkerB / agr） */
  readonly displayName: string;                 /** 外部 AI 展示名 */
  readonly helperName?: string;                 /** 配置中匹配的 helper.name */
  readonly prefixes?: readonly string[];        /** 外部 AI 关联触发前缀列表 */
  readonly matchedPrefix?: string;              /** 本次入站命中的前缀或路由规则标识 */
  readonly description?: string;                /** 可选外部 AI 角色描述 */
  readonly kind?: string;                       /** 可选外部 AI 类别标识（如 Antigravity / agr） */
  readonly capabilities?: readonly string[];    /** 可选已注册 worker 声明的能力标签列表 */
  readonly relayMessageId?: number;             /** 关联的 relay_messages 主键 ID */
  readonly forwardedAt: number;                 /** 转发入队毫秒时间戳 */
}

/** 消息内联富媒体条目类型（图片 / 音频 / 视频）。 */
export type InlineMediaKind = 'image' | 'audio' | 'video';

/** 消息正文中解析或由附件提取出的内联富媒体渲染项。 */
export interface InlineMediaItem {
  readonly id: string;                 /** 渲染条目唯一键 */
  readonly kind: InlineMediaKind;      /** 媒体类别（image / audio / video） */
  readonly name: string;               /** 展示文件名 */
  readonly rawPath: string;            /** 原始路径文本（加载失败降级路径徽章用） */
  readonly mediaUrl?: string;          /** 安全归一化后的同源只读接口地址或 Data URL */
  readonly durationLabel?: string;     /** 可选音视频时长标签（如 4s） */
  readonly sizeBytes?: number;         /** 可选文件字节大小 */
}

/** 图片灯箱放大预览载荷（兼容上传 Data URL 与内联沙箱图片）。 */
export interface LightboxImagePreview {
  readonly name: string;      /** 图片文件名 */
  readonly size: number;      /** 字节大小（未知为 0） */
  readonly dataUrl: string;   /** 可直接展示的图片地址（Data URL / Blob URL / 同源 URL） */
}

/** 浏览器 localStorage 缓存的最近会话摘要条目。 */
export interface LocalSessionSummary {
  readonly id: string;                        /** 会话主键 ID */
  readonly title: string;                     /** 会话首句摘要标题 */
  readonly botId: string;                     /** 关联机器人 ID */
  readonly botName: string;                   /** 关联机器人名称 */
  readonly model: string;                     /** 模型标识 */
  readonly workspace: string;                 /** 绑定工作区名称 */
  readonly state: SessionState;               /** 最近已知会话状态 */
  readonly steps: number;                     /** 最近已知累计步数 */
  readonly kind?: BotSessionKind;             /** 会话类型（front / background） */
  readonly channel?: string;                  /** 可选会话所属外部渠道标识（如 feishu） */
  readonly originSessionId?: string;          /** 最初源会话 ID（分叉会话非空） */
  readonly taskId?: string;                   /** 可选关联任务 ID */
  readonly relayPending?: RelayPendingMeta;   /** 可选当前挂起等待外部 Relay AI 的元数据 */
  readonly updatedAt: number;                 /** 最近活跃毫秒时间戳 */
}

/** GET ./api/sessions 返回的服务端持久化会话摘要条目。 */
export interface ServerSessionSummary {
  readonly id: string;                        /** 会话主键 ID */
  readonly botId: string;                     /** 关联机器人 ID */
  readonly botName: string;                   /** 关联机器人显示名称 */
  readonly workspace: string;                 /** 绑定工作区名称 */
  readonly kind?: BotSessionKind;             /** 会话类型（front / background） */
  readonly state: SessionState;               /** 当前运行状态 */
  readonly steps: number;                     /** 累计推理步数 */
  readonly reply: string;                     /** 最近一轮回复或摘要文本 */
  readonly updatedAt: number;                 /** 最近更新毫秒时间戳 */
  readonly createdAt: number;                 /** 会话创建毫秒时间戳 */
  readonly taskId?: string;                   /** 可选关联任务 ID */
  readonly model?: string;                    /** 可选绑定模型标识 */
  readonly channel?: string;                  /** 可选会话所属外部渠道标识（如 feishu） */
  readonly originSessionId?: string;          /** 可选源会话 ID */
  readonly relayPending?: RelayPendingMeta;   /** 可选当前挂起等待外部 Relay AI 的元数据 */
}

/** GET ./api/sessions 查询参数（#783 单对象入参）。 */
export interface FetchServerSessionsParams {
  readonly botId?: string;          /** 可选按机器人 ID 筛选 */
  readonly workspace?: string;      /** 可选按工作区名筛选 */
  readonly kind?: BotSessionKind;   /** 可选按会话类型筛选 */
  readonly limit?: number;          /** 可选返回条数上限（默认 100） */
  readonly signal?: AbortSignal;    /** 可选取消请求信号 */
}

/** GET ./api/sessions 前端响应包装（含 404 温和降级标记）。 */
export interface ServerSessionsListResult {
  readonly available: boolean;                        /** 服务端是否已提供会话列表接口 */
  readonly sessions: readonly ServerSessionSummary[]; /** 服务端会话摘要数组 */
}

/** POST ./api/sessions/:id/stop 停止运行中会话响应。 */
export interface StopSessionResponse {
  readonly ok: boolean;             /** 请求成功标记 */
  readonly sessionId: string;       /** 目标会话唯一 ID */
  readonly stopped: boolean;        /** 本次是否实际中止了活跃执行 */
  readonly state: SessionState;     /** 停止后的会话状态 */
}

/** GET /api/programs 返回的托管外部程序运行时快照。 */
export interface ProgramSnapshot {
  readonly name: string;                         /** 托管程序唯一标识名 */
  readonly title: string;                        /** 界面与托盘显示标题 */
  readonly enabled: boolean;                     /** 是否在配置中启用 */
  readonly status: ProgramRuntimeStatus;         /** 当前运行态 */
  readonly mode?: ProgramMode;                   /** 管理模式（缺省 managed） */
  readonly controllable?: boolean;               /** 是否允许前端启停（external_probe 为 false） */
  readonly hasProbe?: boolean;                   /** 是否已配置探活目标（probe 或 healthUrl） */
  readonly detectedExternal?: boolean;           /** 是否为探活发现的外部独立运行进程 */
  readonly pid: number | null;                   /** 存活子进程 PID */
  readonly url: string | null;                   /** 可选界面访问地址 */
  readonly healthUrl: string | null;             /** 可选健康探活地址 */
  readonly windowMode: ProgramWindowMode;        /** 窗口打开模式 */
  readonly autoStart: boolean;                   /** 是否随主服务自动拉起 */
  readonly killOnExit: boolean;                  /** 主服务退出时是否连带关闭 */
  readonly startedAt: number | null;             /** 最近启动毫秒时间戳 */
  readonly lastProbeAt?: number | null;          /** 最近探活毫秒时间戳 */
  readonly lastProbeLatencyMs?: number | null;   /** 最近探活耗时毫秒数 */
  readonly lastError: string;                    /** 最近错误摘要 */
  readonly restartCount: number;                 /** 累计重启次数 */
}

/** GET /api/settings 脱敏配置响应。 */
export interface SettingsSnapshotResponse {
  readonly ok: boolean;                          /** 请求成功标记 */
  readonly settings: Record<string, unknown>;    /** 经脱敏处理后的配置对象 */
}

/** POST /api/settings/reload 热重载配置响应。 */
export interface ReloadSettingsResponse {
  readonly ok: boolean;                          /** 请求成功标记 */
  readonly reloaded: boolean;                    /** 是否已触发内存重读 */
  readonly written: boolean;                     /** 是否写回磁盘 */
  readonly settings: Record<string, unknown>;    /** 重载后的脱敏配置对象 */
}

/** 对话流中渲染的单条折叠工具轨迹项。 */
export interface ChatToolTraceItem {
  readonly callId: string;                        /** 工具调用唯一 ID */
  readonly name: string;                          /** 工具名称 */
  readonly arguments: Record<string, unknown>;    /** 结构化输入参数 */
  readonly output: string;                        /** 工具执行返回内容 */
  readonly isError: boolean;                      /** 工具执行是否失败 */
  readonly hasOutput: boolean;                    /** 是否已收到对应 toolResult */
}

/** 对话流中按回合分组的展示节点（用户气泡或助手含工具轨迹回复）。 */
export interface ChatTurnDisplayItem {
  readonly id: string;                                      /** 渲染节点唯一 Key */
  readonly role: 'user' | 'assistant';                      /** 对话角色 */
  readonly text: string;                                    /** 用户输入或助手最终文本 */
  readonly preambles: readonly string[];                    /** 调用工具前产生的过程提示语 */
  readonly toolTraces: readonly ChatToolTraceItem[];        /** 本轮配对后的工具调用轨迹 */
  readonly timestamp: number;                               /** 展示毫秒时间戳 */
  readonly channel?: string;                                /** 可选消息入站渠道标识（如 feishu / http） */
  readonly from?: string;                                   /** 可选消息发送方标识（如 feishu:ou_xxx） */
  readonly attachments?: readonly ChatAttachment[];         /** 可选用户发送的图片或文件附件列表 */
  readonly errorNotice?: string;                            /** 失败或中止时的醒目错误摘要 */
  readonly statusBadge?: SessionState;                      /** 末尾回合状态标 */
  readonly replyToText?: string;                            /** 可选本轮回复对应的用户原提问文本（#421） */
}

/** 单条脱敏结构化事件轨迹条目（与服务端 TraceEventItem 对齐）。 */
export interface TraceEventItem {
  readonly seq: number;                          /** 全局单调递增事件序号 */
  readonly sessionId: string | null;             /** 关联会话 ID（全局事件为 null） */
  readonly eventName: string;                    /** 事件名称（如 context-fit/assemble） */
  readonly kind: string;                         /** 事件分类标识（如 dispatch / context-fit） */
  readonly source: string;                       /** 事件来源模块或调用点位置 */
  readonly facts: Record<string, unknown>;       /** 已脱敏的关键运行变量字典 */
  readonly changedKeys: readonly string[];       /** 相比同会话历史发生变化的变量键名列表 */
  readonly blobHash: string | null;              /** 关联去重快照内容哈希（无快照为 null） */
  readonly createdAt: number;                    /** 事件入库毫秒时间戳 */
}

/** 按内容哈希懒加载的脱敏去重快照记录（与服务端 TraceBlobRecord 对齐）。 */
export interface TraceBlobRecord {
  readonly hash: string;         /** 快照内容 SHA-256 哈希主键 */
  readonly content: string;      /** 经脱敏处理后的快照完整文本 */
  readonly byteLen: number;      /** 快照文本 UTF-8 字节长度 */
  readonly createdAt: number;    /** 首次存入毫秒时间戳 */
}

/** 事件轨迹录制模式（与服务端 TraceRecordMode 对齐）。 */
export type TraceRecordMode = 'on_demand' | 'all';

/** 事件轨迹排序方向（asc 升序 / desc 倒序最新在顶）。 */
export type TraceSortOrder = 'asc' | 'desc';

/** 单会话调试录制模式状态响应（GET / POST ./api/sessions/:id/trace-mode）。 */
export interface SessionTraceModeResult {
  readonly available: boolean;           /** 服务端是否支持 trace-mode 路由 */
  readonly sessionId: string;            /** 目标会话唯一 ID */
  readonly enabled: boolean;             /** 该会话是否开启持续调试录制 */
  readonly recordMode: TraceRecordMode;  /** 服务端全局 trace 录制模式 */
}

/** 清空单会话事件轨迹响应（DELETE ./api/sessions/:id/trace）。 */
export interface ClearSessionTraceResult {
  readonly ok: boolean;                  /** 清空操作成功标志 */
  readonly sessionId: string;            /** 目标会话唯一 ID */
  readonly deletedCount: number;         /** 实际删除的事件轨迹条数 */
}

/** 查询会话事件轨迹参数（#783 单对象入参）。 */
export interface FetchSessionTraceParams {
  readonly sessionId: string;        /** 目标会话唯一 ID */
  readonly onlyKeyVars?: boolean;    /** 为 true 时传 onlyKeyVars=1 仅拉取关键变量变化事件 */
  readonly afterSeq?: number;        /** 可选增量起始序号游标 */
  readonly beforeSeq?: number;       /** 可选向前翻页上界序号游标（加载 seq < beforeSeq 的更早记录） */
  readonly limit?: number;           /** 可选返回条数上限 */
  readonly order?: TraceSortOrder;   /** 可选排序方向（默认 desc 最新在顶） */
  readonly signal?: AbortSignal;     /** 可选取消请求信号 */
}

/** 会话事件轨迹前端查询结果（含 trace 插件是否已挂载标记及翻页游标）。 */
export interface SessionTraceResult {
  readonly available: boolean;                    /** 服务端是否已挂载 trace 插件（404 降级标记） */
  readonly sessionId: string;                     /** 查询的目标会话 ID */
  readonly count: number;                         /** 本次返回轨迹条数 */
  readonly latestSeq: number;                     /** 本批次最大 seq 游标 */
  readonly oldestSeq: number | null;              /** 本批次最小 seq 游标（空列表为 null） */
  readonly hasMore: boolean;                      /** 是否仍有更早或更多连续记录可加载 */
  readonly events: readonly TraceEventItem[];     /** 脱敏事件轨迹列表 */
}

/** 管理员事件轨迹存储统计快照（GET ./api/trace/stats）。 */
export interface TraceStorageStats {
  readonly eventCount: number;              /** 事件轨迹总条数 */
  readonly sessionCount: number;            /** 包含轨迹的不同会话数量 */
  readonly blobCount: number;               /** 去重快照缓存块总数 */
  readonly orphanBlobCount: number;         /** 无事件引用的孤儿缓存块数 */
  readonly blobBytes: number;               /** 去重快照缓存估算总字节数 */
  readonly recordMode: TraceRecordMode;     /** 当前生效的事件轨迹录制模式 */
  readonly dbFileBytes: number | null;      /** 主数据库文件字节大小（不可读为 null） */
  readonly walFileBytes: number | null;     /** WAL 日志文件字节大小（缺失或不可读为 null） */
}

/** 事件轨迹存储统计前端拉取结果（支持 403/404 优雅降级）。 */
export interface TraceStatsResult {
  readonly available: boolean;            /** 服务端是否已挂载轨迹统计接口 */
  readonly forbidden: boolean;            /** 当前账号是否缺少管理员权限（403） */
  readonly stats?: TraceStorageStats;     /** 统计快照对象 */
}

/** 管理员执行事件轨迹与孤儿缓存清理入参（POST ./api/trace/prune，#783 单对象入参）。 */
export interface PruneTraceStorageParams {
  readonly olderThanDays?: number;    /** 按天清理早于指定天数的历史轨迹 */
  readonly clearAll?: boolean;        /** 为 true 时清空全部历史轨迹 */
  readonly compactWal?: boolean;      /** 清理后是否执行 WAL 日志整理 */
}

/** 管理员执行事件轨迹清理响应结果（POST ./api/trace/prune）。 */
export interface PruneTraceStorageResult {
  readonly ok: boolean;                      /** 清理操作成功标志 */
  readonly deletedEvents: number;            /** 实际删除的事件轨迹条数 */
  readonly deletedOrphanBlobs: number;       /** 实际回收的孤儿缓存块数量 */
  readonly walCompacted: boolean;            /** 是否成功完成 WAL 日志整理 */
  readonly statsAfter: TraceStorageStats;    /** 清理完成后的最新存储统计 */
}

/** 人工审批工单生命周期状态（与服务端 ApprovalStatus 对齐）。 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'timeout' | 'cancelled';

/** 节点级审批放行模式枚举（manual 人工逐条审批 / ai_auto JEV 低风险自动放行）。 */
export type ApprovalMode = 'manual' | 'ai_auto';

/** Layer-1 确定性硬红线裁决枚举。 */
export type ApprovalRedlineVerdict = 'pass' | 'force_human' | 'hard_block';

/** Layer-1 确定性硬红线结果快照。 */
export interface ApprovalRedlineResult {
  readonly verdict: ApprovalRedlineVerdict;    /** 红线裁决结果（pass / force_human / hard_block） */
  readonly ruleId: string;                     /** 命中规则标识 */
  readonly reason: string;                     /** 中文可读红线说明 */
}

/** 节点级审批放行模式前端配置快照（GET / PUT ./api/approvals/settings）。 */
export interface ApprovalSettings {
  readonly available: boolean;             /** 服务端是否已挂载审批模式设置接口 */
  readonly mode: ApprovalMode;             /** 当前生效审批模式（manual / ai_auto） */
  readonly source: 'db' | 'config';        /** 生效值来源（db 持久化覆盖或 config 默认值） */
  readonly configDefault: ApprovalMode;    /** config.yaml 默认审批模式 */
}

/** 低思考决策模型风险等级枚举。 */
export type DecisionRiskLevel = 'low' | 'medium' | 'high';

/** 低思考决策模型预审建议结论枚举。 */
export type DecisionVerdict = 'pass' | 'need_human' | 'reject';

/** 审批工单附带的低思考决策模型预审评分卡（与服务端 DecisionJudgeResult 对齐）。 */
export interface DecisionJudgeResult {
  readonly risk: DecisionRiskLevel;     /** 风险等级（low / medium / high） */
  readonly verdict: DecisionVerdict;    /** 建议结论（pass / need_human / reject） */
  readonly score: number;               /** 安全置信度评分（0~1，越高越安全） */
  readonly reason: string;              /** 大白话预审理由 */
  readonly model: string;               /** 实际参与判定的模型或降级标识 */
  readonly fallback: boolean;           /** 是否因缺模型/超时/异常触发安全降级 */
  readonly elapsedMs: number;           /** 预审耗时毫秒数 */
}

/** 人工审批工单完整记录快照（与服务端 ApprovalRecord 对齐）。 */
export interface ApprovalRecord {
  readonly id: string;                        /** 审批工单唯一 ID */
  readonly kind: string;                      /** 审批动作类型（如 run_command / write_file） */
  readonly summary: string;                   /** 一句话审批摘要 */
  readonly detail: string;                    /** 审批动作详情 */
  readonly sessionId: string;                 /** 所属会话 ID */
  readonly botId: string;                     /** 所属机器人 ID */
  readonly workspace: string;                 /** 关联授权工作区名称 */
  readonly status: ApprovalStatus;            /** 当前审批状态 */
  readonly approved: boolean;                 /** 是否已获合法批准（仅 approved 为 true） */
  readonly note: string;                      /** 审批备注或拒绝/超时/取消原因 */
  readonly decidedBy?: string;                /** 可选决议主体标识（ai:jev / redline / human:<actor>） */
  readonly decisionNote?: string;             /** 可选决议原因正文 */
  readonly redline?: ApprovalRedlineResult;   /** 可选硬红线评估结果快照 */
  readonly decision?: DecisionJudgeResult;    /** 可选低思考决策模型预审评分卡 */
  readonly createdAt: number;                 /** 工单创建毫秒时间戳 */
  readonly decidedAt: number | null;          /** 工单落定毫秒时间戳 */
  readonly expiresAt: number;                 /** 自动超时截止毫秒时间戳 */
}

/** 查询审批工单列表参数（#783 单对象入参）。 */
export interface FetchApprovalsParams {
  readonly status?: ApprovalStatus;    /** 可选按审批状态筛选 */
  readonly signal?: AbortSignal;       /** 可选取消请求信号 */
}

/** 审批工单前端列表响应（含 approval 插件是否已挂载标记）。 */
export interface ApprovalsListResult {
  readonly available: boolean;                        /** 服务端是否已挂载 approval 插件（404 降级标记） */
  readonly approvals: readonly ApprovalRecord[];      /** 审批工单列表快照 */
}

/** 提交审批决议参数（#783 单对象入参）。 */
export interface DecideApprovalParams {
  readonly requestId: string;    /** 目标审批工单 ID */
  readonly approve: boolean;     /** 是否批准执行 */
  readonly note?: string;        /** 可选审批意见备注 */
}

/** SSE `event: session` 实时状态更新载荷（与服务端 SseSessionEventPayload 对齐）。 */
export interface SseSessionEventPayload {
  readonly sessionId: string;                       /** 会话唯一 ID */
  readonly state: SessionState;                     /** 会话当前运行状态 */
  readonly status: SessionState;                    /** 状态兼容字段 */
  readonly prevState?: string;                      /** 变更前旧状态 */
  readonly botId?: string;                          /** 所属机器人 ID */
  readonly botName?: string;                        /** 所属机器人显示名 */
  readonly steps: number;                           /** 累计推理步数 */
  readonly reply: string;                           /** 当前回复或摘要文本 */
  readonly model?: string;                          /** 当前绑定模型标识 */
  readonly kind?: string;                           /** 会话类型（front / background） */
  readonly relayMessageId?: number;                 /** 可选本次实时到达的外部 Relay 回执 ID */
  readonly relayPending?: RelayPendingMeta | null;  /** 可选外部 Relay AI 挂起元信息（null 表示已回信清除） */
  readonly updatedAt: number;                       /** 事件生成毫秒时间戳 */
}

/** SSE `event: done` 终态结束载荷（与服务端 SseDoneEventPayload 对齐）。 */
export interface SseDoneEventPayload {
  readonly ok: boolean;                             /** 是否以 done 正常完成 */
  readonly sessionId: string;                       /** 会话唯一 ID */
  readonly state: SessionState;                     /** 终态状态（done / stopped / failed） */
  readonly status: SessionState;                    /** 状态兼容字段 */
  readonly botId?: string;                          /** 处理机器人 ID */
  readonly botName?: string;                        /** 处理机器人显示名 */
  readonly steps: number;                           /** 累计推理步数 */
  readonly reply: string;                           /** 最终回复或失败摘要 */
  readonly messageId?: string;                      /** 持久化消息 ID（如有） */
  readonly turnNodeId?: string;                     /** 完结轮次可寻址节点 ID（如有） */
  readonly relayPending?: RelayPendingMeta | null;  /** 可选外部 Relay AI 挂起元信息（null 表示已清除） */
  readonly error?: string;                          /** 失败错误摘要（如有） */
  readonly updatedAt: number;                       /** 完结毫秒时间戳 */
}

/** 订阅会话实时 SSE 事件流参数（#783 单对象入参）。 */
export interface SubscribeSessionEventsParams {
  readonly sessionId: string;                                         /** 目标会话唯一 ID */
  readonly afterSeq?: number;                                         /** 断线续传起点游标（只推 seq > afterSeq） */
  readonly signal?: AbortSignal;                                      /** 取消订阅与干净断流信号 */
  readonly onTrace?: (eventItem: TraceEventItem) => void;             /** 收到 trace 增量帧回调 */
  readonly onSession?: (payload: SseSessionEventPayload) => void;     /** 收到 session 状态帧回调 */
  readonly onDone?: (payload: SseDoneEventPayload) => void;           /** 收到 done 终态帧回调 */
  readonly onComment?: (commentText: string) => void;                 /** 可选心跳或注释帧回调 */
}

/** 单次 SSE 事件流消费结果摘要。 */
export interface SubscribeSessionEventsResult {
  readonly receivedDone: boolean;                  /** 是否收到终态 done 事件 */
  readonly endedCleanly: boolean;                  /** HTTP 响应流是否自然读到 EOF */
  readonly lastSeq: number;                        /** 本次消费到的最大 trace seq 游标 */
  readonly donePayload?: SseDoneEventPayload;      /** 终态 done 载荷（如已收到） */
}

/** 统一任务生命周期状态枚举（与后端 ./api/tasks 对齐）。 */
export type TaskStatus = 'inbox' | 'todo' | 'doing' | 'blocked' | 'done' | 'cancelled';

/** 统一任务执行主体枚举（human 个人清单 / bot AI 任务）。 */
export type TaskExecutor = 'human' | 'bot';

/** 统一任务巡检策略枚举（none 不巡检 / watch 观测 / auto 自动执行）。 */
export type TaskPatrolMode = 'none' | 'watch' | 'auto';

/** 动态标签筛选器多标签匹配模式（AND 全匹配 / OR 任一匹配）。 */
export type TaskFilterMatchMode = 'and' | 'or';

/** 任务接力跟帖发布者身份角色枚举。 */
export type TaskReplyRole = 'boss' | 'human' | 'bot';

/** 存储在任务 meta.replies 中的单条协同跟帖回复。 */
export interface TaskReplyEntry {
  readonly id: string;               /** 回复条目唯一 ID */
  readonly author: string;           /** 发布者显示名称（如 管理员 / 主控 / 助手） */
  readonly role: TaskReplyRole;      /** 发布者身份角色 */
  readonly content: string;          /** Markdown 富文本回复正文 */
  readonly createdAt: number;        /** 发布毫秒时间戳 */
}

/** 保存的跟帖发布身份偏好。 */
export interface TaskReplyIdentity {
  readonly author: string;           /** 显示名称 */
  readonly role: TaskReplyRole;      /** 角色分类 */
}

/** 409 占坑互斥锁冲突明细条目。 */
export interface TaskLockConflictDetail {
  readonly lockTag: string;          /** 发生冲突的占坑标签 */
  readonly taskId: string;           /** 当前正持有该锁的 doing 任务 ID */
  readonly title: string;            /** 当前持锁任务标题 */
  readonly owner: string;            /** 当前持锁负责人或节点 */
}

/** 任务关联的节点网址与直达链接条目。 */
export interface TaskNodeLink {
  readonly label: string;    /** 链接展示名称 */
  readonly url: string;      /** 目标访问地址（支持 ./ 相对路径或 http/https） */
  readonly kind?: string;    /** 可选链接分类标识（如 arch / doc / demo） */
}

/** 统一任务记录快照（与服务端 GET/POST/PATCH ./api/tasks 对齐）。 */
export interface TaskRecord {
  readonly id: string;                           /** 任务主键 ID */
  readonly title: string;                        /** 任务标题 */
  readonly description: string;                  /** Markdown 富文本正文描述 */
  readonly status: TaskStatus;                   /** 生命周期状态 */
  readonly priority: number;                     /** 优先级（0=P0最高 .. 3=P3最低） */
  readonly executor: TaskExecutor;               /** 执行主体类型（human / bot） */
  readonly patrol: TaskPatrolMode;               /** 巡检模式（none / watch / auto） */
  readonly owner: string;                        /** 负责人或认领节点 */
  readonly workspace: string;                    /** 关联授权工作区名称 */
  readonly sessionId: string | null;             /** 当前执行会话 ID（可空） */
  readonly originSessionId: string | null;       /** 源会话或分叉父会话 ID（可空） */
  readonly lockTags: readonly string[];          /** 占坑互斥锁标签列表 */
  readonly tags: readonly string[];              /** 自由分类标签列表 */
  readonly dueAt: number | null;                 /** 截止毫秒时间戳（可空） */
  readonly remindAt: number | null;              /** 提醒或下次巡检时间戳（可空） */
  readonly humanOnly: boolean;                   /** 人类专属硬锁标志 */
  readonly pinnedEntry?: boolean;                /** 是否常驻置顶协同入口卡 */
  readonly targetAgent?: string;                 /** 目标协同中控标识（如 coordinator / worker） */
  readonly links?: readonly TaskNodeLink[];      /** 节点网址与直达链接列表 */
  readonly resultSummary: string;                /** 执行结果或验收总结 */
  readonly meta: Record<string, unknown>;        /** 扩展元数据字典（含 replies 等） */
  readonly createdAt: number;                    /** 创建毫秒时间戳 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
  readonly completedAt: number | null;           /** 完成毫秒时间戳（可空） */
}

/** GET ./api/tasks/export 返回的任务全集本地快照结构。 */
export interface TasksExportSnapshot {
  readonly ok: boolean;                      /** 导出成功标记 */
  readonly exportedAt: number;               /** 导出生成毫秒时间戳 */
  readonly version: string;                  /** 平台版本号 */
  readonly count: number;                    /** 导出任务总数 */
  readonly tasks: readonly TaskRecord[];     /** 全量任务记录列表 */
}

/** POST ./api/tasks/:id/replies 原子追加协同跟帖请求参数。 */
export interface AppendTaskReplyParams {
  readonly taskId: string;           /** 目标任务主键 ID */
  readonly author: string;           /** 发布者显示名称 */
  readonly role: TaskReplyRole;      /** 发布者身份角色（boss / human / bot） */
  readonly content: string;          /** Markdown 富文本跟帖正文 */
}

/** POST ./api/tasks/:id/replies 原子追加跟帖响应结果。 */
export interface AppendTaskReplyResponse {
  readonly ok: boolean;              /** 请求成功标记 */
  readonly task: TaskRecord;         /** 服务端原子更新后的完整任务记录 */
  readonly reply: TaskReplyEntry;    /** 本次新写入的跟帖条目 */
}

/** 用户可自由增删改的动态标签筛选器配置（持久化至 localStorage）。 */
export interface SavedTaskFilterView {
  readonly id: string;                       /** 筛选器唯一 ID */
  readonly name: string;                     /** 筛选器显示名称 */
  readonly includeTags: readonly string[];   /** 需包含的标签集合（不含 #） */
  readonly excludeTags: readonly string[];   /** 需排除的标签集合（NOT） */
  readonly matchMode: TaskFilterMatchMode;   /** 多标签组合逻辑（and / or） */
}

/** GET ./api/tasks 前端响应包装（含 404 降级标记）。 */
export interface TasksListResult {
  readonly available: boolean;                 /** 服务端是否已挂载 tasks 插件 */
  readonly tasks: readonly TaskRecord[];       /** 任务记录数组 */
}

/** POST ./api/tasks 创建任务请求体。 */
export interface CreateTaskInput {
  readonly title: string;                        /** 必填非空任务标题 */
  readonly description?: string;                 /** 富文本描述正文 */
  readonly status?: TaskStatus;                  /** 初始状态 */
  readonly priority?: number;                    /** 优先级（0..3） */
  readonly executor?: TaskExecutor;              /** 执行主体（human / bot） */
  readonly patrol?: TaskPatrolMode;              /** 巡检模式（none / watch / auto） */
  readonly owner?: string;                       /** 负责人或认领节点 */
  readonly workspace?: string;                   /** 关联工作区名称 */
  readonly humanOnly?: boolean;                  /** 人类专属硬锁开关 */
  readonly pinnedEntry?: boolean;                /** 是否常驻置顶协同入口卡 */
  readonly targetAgent?: string;                 /** 目标协同中控标识 */
  readonly links?: readonly TaskNodeLink[];      /** 节点网址与直达链接列表 */
  readonly tags?: readonly string[];             /** 自由标签数组 */
  readonly lockTags?: readonly string[];         /** 占坑互斥锁标签数组 */
  readonly meta?: Record<string, unknown>;       /** 可选扩展元数据 */
  readonly actor?: 'human';                      /** 调用主体固定传 human */
}

/** CreateTaskPayload 类型别名（对齐前后端新契约命名）。 */
export type CreateTaskPayload = CreateTaskInput;

/** PATCH ./api/tasks/:id 更新任务请求体。 */
export interface UpdateTaskInput {
  readonly title?: string;                       /** 更新标题 */
  readonly description?: string;                 /** 更新富文本描述 */
  readonly status?: TaskStatus;                  /** 更新状态 */
  readonly priority?: number;                    /** 更新优先级（0..3） */
  readonly executor?: TaskExecutor;              /** 更新执行主体 */
  readonly patrol?: TaskPatrolMode;              /** 更新巡检策略 */
  readonly owner?: string;                       /** 更新负责人 */
  readonly workspace?: string;                   /** 更新工作区 */
  readonly humanOnly?: boolean;                  /** 更新人类专属锁 */
  readonly pinnedEntry?: boolean;                /** 更新是否常驻置顶协同入口 */
  readonly targetAgent?: string;                 /** 更新目标协同中控标识 */
  readonly links?: readonly TaskNodeLink[];      /** 更新节点网址列表 */
  readonly tags?: readonly string[];             /** 更新自由标签数组 */
  readonly lockTags?: readonly string[];         /** 更新互斥锁标签数组 */
  readonly meta?: Record<string, unknown>;       /** 更新扩展元数据（含 replies） */
  readonly actor?: 'human';                      /** 调用主体固定传 human */
}

/** UpdateTaskPayload 类型别名（对齐前后端新契约命名）。 */
export type UpdateTaskPayload = UpdateTaskInput;

/** 授权工作区摘要条目（GET ./api/workspaces）。 */
export interface WorkspaceProfile {
  readonly name: string;    /** 工作区名称 */
  readonly root: string;    /** 归一化物理根路径或描述 */
}

/** 工作区列表响应包装（含 404 降级标记）。 */
export interface WorkspacesListResult {
  readonly available: boolean;                         /** 服务端是否已挂载工作区浏览路由 */
  readonly workspaces: readonly WorkspaceProfile[];    /** 授权工作区清单 */
}

/** 工作区目录树节点条目（GET ./api/workspaces/:name/tree）。 */
export interface WorkspaceTreeEntry {
  readonly name: string;             /** 文件或目录名称 */
  readonly path: string;             /** 相对工作区路径 */
  readonly isDir: boolean;           /** 是否为子目录 */
  readonly size: number | null;      /** 文件字节大小（目录为 null） */
  readonly updatedAt: number | null; /** 更新毫秒时间戳（可空） */
}

/** 工作区目录树查询结果（含 404 降级标记）。 */
export interface WorkspaceTreeResult {
  readonly available: boolean;                       /** 目录浏览接口是否可用 */
  readonly path: string;                             /** 当前目录相对路径 */
  readonly entries: readonly WorkspaceTreeEntry[];   /** 排序后的目录条目数组 */
  readonly errorHint?: string;                       /** 温和降级提示信息 */
}

/** 工作区文本文件预览结果（GET ./api/workspaces/:name/file）。 */
export interface WorkspaceFileResult {
  readonly available: boolean;    /** 文件预览接口是否可用 */
  readonly path: string;          /** 文件相对路径 */
  readonly content: string;       /** 只读文本内容 */
  readonly byteLen: number;       /** 字节大小 */
  readonly truncated: boolean;    /** 是否因过大被截断 */
  readonly isBinary: boolean;     /** 是否为二进制不可预览文件 */
  readonly errorHint?: string;    /** 降级或不可读原因说明 */
}

/** 蜂群工作区活跃读写锁快照（GET ./api/swarm/locks）。 */
export interface SwarmLockSnapshot {
  readonly lockId: string;                  /** 锁唯一标识 */
  readonly workspace: string;               /** 锁定的工作区名称 */
  readonly lockMode: 'readonly' | 'write';  /** 锁模式（readonly / write） */
  readonly batchId: string;                 /** 所属蜂群批次 ID */
  readonly memberId: string;                /** 所属子成员 ID */
  readonly workerName: string;              /** 子工人角色名称 */
  readonly childSessionId: string;          /** 关联后台子会话 ID */
  readonly acquiredAt: number;              /** 获取锁的毫秒时间戳 */
}

/** 蜂群活跃锁列表查询结果（含 404 降级标记）。 */
export interface SwarmLocksResult {
  readonly available: boolean;                         /** swarm 插件是否可用 */
  readonly locks: readonly SwarmLockSnapshot[];        /** 活跃锁数组 */
}

/** 记忆检索命中单条记录（GET ./api/memory/search）。 */
export interface MemorySearchHit {
  readonly docId: string;                        /** 记忆文档主键 */
  readonly scope: string;                        /** 隔离域 */
  readonly title: string;                        /** 文档标题 */
  readonly content: string;                      /** 脱敏后正文片段 */
  readonly tags: readonly string[];              /** 标签列表 */
  readonly source: string;                       /** 来源标识 */
  readonly status: 'active' | 'invalidated';     /** 文档有效状态 */
  readonly version: number;                      /** 版本号 */
  readonly score: number;                        /** 相关性评分 */
  readonly matchSource: 'fts5' | 'like' | 'vgr'; /** 检索引擎来源 */
  readonly updatedAt: number;                    /** 更新毫秒时间戳 */
}

/** 记忆检索前端响应包装（含 404 降级标记）。 */
export interface MemorySearchResult {
  readonly available: boolean;                   /** memory 插件是否可用 */
  readonly ok: boolean;                          /** 检索是否成功 */
  readonly engine: string;                       /** 实际使用的检索引擎 */
  readonly degraded: boolean;                    /** 是否发生 VGR 降级 */
  readonly warning?: string;                     /** 降级原因告警 */
  readonly total: number;                        /** 命中总数 */
  readonly items: readonly MemorySearchHit[];    /** 命中列表 */
}

/** 账号权限角色枚举（与服务端 AuthRole 对齐）。 */
export type AuthAccountRole = 'boss_admin' | 'member' | 'guest' | 'worker_relay' | 'anonymous';

/** 账号启用状态枚举。 */
export type AuthAccountStatus = 'active' | 'disabled';

/** 账号与可管理用户资料快照（与服务端 AuthUserProfile 对齐）。 */
export interface AuthUserProfile {
  readonly id: string;                            /** 用户主键 ID（本机免密或静态令牌为主串时可为空串） */
  readonly username: string;                      /** 唯一登录用户名 */
  readonly displayName: string;                   /** 界面显示昵称 */
  readonly role: AuthAccountRole;                 /** 权限角色 */
  readonly status: AuthAccountStatus;             /** 账号状态（active / disabled） */
  readonly allowedWorkspaces: readonly string[];  /** 允许访问的工作区白名单 */
  readonly createdAt?: number;                    /** 创建毫秒时间戳（可选） */
  readonly updatedAt?: number;                    /** 更新毫秒时间戳（可选） */
}

/** GET ./api/auth/me 当前登录身份响应。 */
export interface AuthMeResponse {
  readonly ok: boolean;               /** 请求成功标记 */
  readonly authenticated: boolean;    /** 当前是否已通过认证 */
  readonly role: AuthAccountRole;     /** 当前有效权限角色 */
  readonly isLocal: boolean;          /** 是否源自本机回环访问 */
  readonly user: AuthUserProfile;     /** 当前账号资料快照 */
}

/** POST ./api/auth/login 账号密码登录请求参数。 */
export interface LoginWithPasswordParams {
  readonly username: string;    /** 登录用户名 */
  readonly password: string;    /** 登录密码 */
}

/** POST ./api/auth/login 账号密码登录成功响应。 */
export interface LoginWithPasswordResponse {
  readonly ok: boolean;              /** 请求成功标记 */
  readonly token: string;            /** 签发的 Bearer 会话令牌 */
  readonly expiresAt: number;        /** 会话令牌过期毫秒时间戳 */
  readonly user: AuthUserProfile;    /** 登录成功后的账号资料 */
}

/** POST ./api/users 管理员创建账号请求参数。 */
export interface CreateManagedUserParams {
  readonly username: string;                            /** 唯一登录用户名 */
  readonly password: string;                            /** 初始密码（至少 6 位） */
  readonly displayName?: string;                        /** 可选界面显示昵称 */
  readonly role?: 'boss_admin' | 'member' | 'guest';    /** 可选账号角色（默认 member） */
  readonly allowedWorkspaces?: readonly string[];       /** 可选允许工作区白名单 */
}

/** PATCH ./api/users/:id 管理员更新账号请求参数。 */
export interface UpdateManagedUserParams {
  readonly displayName?: string;                        /** 可选更新显示昵称 */
  readonly role?: 'boss_admin' | 'member' | 'guest';    /** 可选更新账号角色 */
  readonly status?: AuthAccountStatus;                  /** 可选更新启用或停用状态 */
  readonly password?: string;                           /** 可选管理员重置密码 */
  readonly allowedWorkspaces?: readonly string[];       /** 可选更新允许工作区白名单 */
}

/** POST ./api/auth/change-password 当前账号修改密码请求参数。 */
export interface ChangePasswordParams {
  readonly oldPassword: string;    /** 当前旧密码 */
  readonly newPassword: string;    /** 新密码（至少 6 位） */
}

/** GET / PATCH ./api/auth/preferences 跨设备用户偏好持久化响应。 */
export interface UserPreferencesResponse {
  readonly ok: boolean;                             /** 请求成功标记 */
  readonly persisted: boolean;                      /** 是否已持久化到服务端 SQLite users.meta_json */
  readonly username: string;                        /** 当前偏好归属账号用户名 */
  readonly preferences: Record<string, unknown>;    /** 当前合并后的用户偏好字典 */
}

/** 左侧任务内置核心视图枚举（全部 / 常驻入口 / 待办进行中 / 已完成）。 */
export type BuiltinTaskScope = 'all' | 'pinned' | 'active' | 'done';

/** 自定义枚举下拉标签组定义（标准存储格式 `#属性名.值`，持久化于 localStorage）。 */
export interface EnumTagGroupDef {
  readonly id: string;                   /** 枚举属性组唯一 ID */
  readonly name: string;                 /** 属性组名称（如 状态 / 优先级 / 类型 / 中控） */
  readonly options: readonly string[];   /** 可选下拉值列表 */
  readonly color?: string;               /** 可选展示色标（如 blue / gold / purple / cyan） */
}

/** 桌面端任务三栏拖拽宽度持久化配置。 */
export interface TasksPaneWidths {
  readonly leftWidth: number;      /** 左侧视图栏宽度（160..280px） */
  readonly middleWidth: number;    /** 中间清单栏宽度（240..560px） */
}

/** 统一标签+模糊搜索栏解析后的结构化检索条件（全部条件默认严格 AND）。 */
export interface ParsedTaskSearchQuery {
  readonly tags: readonly string[];        /** 已提取并归一化的 #标签列表 */
  readonly keywords: readonly string[];    /** 按空白拆分的普通模糊检索关键词列表（小写） */
}

/** 后台子会话生命周期状态枚举（与后端 SubSessions.ts 对齐）。 */
export type SubSessionStatus = 'running' | 'done' | 'error';

/** GET ./api/sessions/:id/subsessions 返回的单条后台子会话摘要。 */
export interface SubSessionSummary {
  readonly subSessionId: string;        /** 子会话唯一 ID（格式 sub_<timestamp>_<random6>） */
  readonly parentSessionId: string;     /** 所属父会话 ID */
  readonly title: string;               /** 子任务展示标题 */
  readonly bot: string;                 /** 受理机器人 ID */
  readonly workspace: string;           /** 生效工作区名称 */
  readonly status: SubSessionStatus;    /** 当前状态（running / done / error） */
  readonly replyPreview?: string;       /** 完成后的回复预览文本（最多 240 字符） */
  readonly error?: string;              /** 失败时的错误摘要（最多 240 字符） */
  readonly createdAt: number;           /** 派发创建毫秒时间戳 */
  readonly finishedAt?: number;         /** 完成或失败毫秒时间戳 */
}

/** 查询会话关联后台子会话列表入参（#783 单对象入参）。 */
export interface FetchSessionSubSessionsParams {
  readonly sessionId: string;       /** 目标父会话唯一 ID */
  readonly signal?: AbortSignal;    /** 可选取消请求信号 */
}

/** GET ./api/sessions/:id/subsessions 前端响应包装（含 404 降级标记）。 */
export interface SessionSubSessionsResult {
  readonly available: boolean;                         /** 服务端是否已挂载 subsessions 路由 */
  readonly parentSessionId: string;                    /** 目标父会话 ID */
  readonly subsessions: readonly SubSessionSummary[];  /** 关联后台子会话列表 */
}

/** POST ./api/sessions/:id/subsessions 派发后台子会话入参（#783 单对象入参）。 */
export interface SpawnSessionSubSessionParams {
  readonly sessionId: string;             /** 父会话唯一 ID */
  readonly task: string;                  /** 必填非空任务正文 */
  readonly bot?: string;                  /** 可选目标机器人 ID 或名称 */
  readonly workspace?: string;            /** 可选目标工作区名称 */
  readonly title?: string;                /** 可选子任务标题 */
  readonly notifyOnComplete?: boolean;    /** 完成后是否发桌面原生通知 */
}

/** POST ./api/sessions/:id/subsessions 派发后台子会话即时响应。 */
export interface SpawnSessionSubSessionResponse {
  readonly ok: boolean;                /** 派发受理成功标记 */
  readonly subSessionId: string;       /** 新建后台子会话唯一 ID */
  readonly status: SubSessionStatus;   /** 初始状态（running） */
  readonly message: string;            /** 中文状态提示 */
}

/** GET ./api/ctlist/items 返回的精简清单任务摘要（供右侧关联面板展示与直达）。 */
export interface LinkedCtlistItem {
  readonly id: string;                  /** 清单项主键 ID */
  readonly parentId: string | null;     /** 父任务 ID（顶级任务为 null） */
  readonly title: string;               /** 清单任务标题 */
  readonly done: boolean;               /** 是否已完成勾选 */
  readonly tags: readonly string[];     /** 标签列表（不含前导 #） */
  readonly updatedAt: number;           /** 最近更新毫秒时间戳 */
  readonly createdAt?: number;          /** 可选创建毫秒时间戳 */
  readonly blockCount: number;          /** 块式共写 blocks 数量 */
}

/** 查询 CTList 关联任务清单入参（#783 单对象入参）。 */
export interface FetchLinkedCtlistItemsParams {
  readonly signal?: AbortSignal;    /** 可选取消请求信号 */
}

/** POST ./api/ctlist/items 快速新建清单任务入参（#783 单对象入参）。 */
export interface CreateQuickCtlistItemParams {
  readonly title: string;                /** 必填非空清单标题 */
  readonly tags?: readonly string[];     /** 可选标签数组 */
  readonly parentId?: string | null;     /** 可选父任务 ID */
}

/** 单个模型熔断健康状态枚举。 */
export type ModelHealthState = 'healthy' | 'cooldown';

/** 模型 Token 用量统计来源枚举。 */
export type ModelUsageSource = 'none' | 'upstream' | 'estimated' | 'mixed';

/** 单个模型运行态、冷却倒计时与用量统计条目（与 GET ./api/models/health 对齐）。 */
export interface ModelHealthEntry {
  readonly model: string;                  /** 完整模型标识（provider/modelId） */
  readonly providerId: string;             /** 所属供应商 ID */
  readonly modelId: string;                /** 模型 ID */
  readonly state: ModelHealthState;        /** 当前健康状态（healthy / cooldown） */
  readonly totalCalls: number;             /** 累计调用尝试次数 */
  readonly successCount: number;           /** 累计成功次数 */
  readonly failureCount: number;           /** 累计失败次数 */
  readonly consecutiveFailures: number;    /** 当前连续失败次数 */
  readonly cooldownUntil: number | null;   /** 冷却截止毫秒时间戳（健康时为 null） */
  readonly cooldownRemainingMs: number;    /** 距离冷却结束的剩余毫秒数 */
  readonly lastError: string;              /** 最近一次失败原因摘要 */
  readonly lastStatusCode: number | null;  /** 最近一次 HTTP 状态码 */
  readonly lastUsedAt: number | null;      /** 最近一次调用毫秒时间戳 */
  readonly inputTokens: number;            /** 累计输入 Token 数 */
  readonly outputTokens: number;           /** 累计输出 Token 数 */
  readonly totalTokens: number;            /** 累计总 Token 数 */
  readonly usageSource: ModelUsageSource;  /** 用量统计来源 */
  readonly estimatedCost: number;          /** 累计估算或实测费用 */
}

/** GET ./api/models/health 前端响应包装（含不可用降级标记）。 */
export interface ModelsHealthSnapshot {
  readonly ok: boolean;                         /** 请求成功标记 */
  readonly available: boolean;                  /** 服务端模型健康接口是否可用 */
  readonly generatedAt: number;                 /** 快照生成毫秒时间戳 */
  readonly totalModels: number;                 /** 已登记或已统计模型总数 */
  readonly activeCooldownCount: number;         /** 当前处于冷却熔断状态的模型数 */
  readonly models: readonly ModelHealthEntry[]; /** 按模型标识排序的健康度列表 */
}

/** POST ./api/audio/transcribe 语音转文字兜底请求参数（#783 单对象入参）。 */
export interface TranscribeAudioParams {
  readonly audioBase64: string;    /** Base64 字符串或 Data URL 音频载荷 */
  readonly mimeType?: string;      /** 可选音频 MIME 类型（如 audio/webm、audio/mp4） */
  readonly language?: string;      /** 可选语音语言提示（如 zh / en） */
  readonly providerId?: string;    /** 可选显式指定模型供应商 ID */
  readonly signal?: AbortSignal;   /** 可选取消请求信号 */
}

/** POST ./api/audio/transcribe 语音转文字响应结果。 */
export interface TranscribeAudioResponse {
  readonly ok: boolean;            /** 转写成功标记 */
  readonly text: string;           /** 识别出的纯文本内容 */
  readonly providerId: string;     /** 实际执行转写的供应商 ID */
  readonly model: string;          /** 实际使用的语音转写模型名 */
}

/** 架构画布四条核心链路标识。 */
export type ArchSnapshotChainId = 'boot' | 'channel' | 'patrol' | 'trace';

/** 单个架构节点在一次真实运行中的脱敏变量与耗时快照。 */
export interface ArchNodeLiveValue {
  readonly hit: boolean;                        /** 本次运行是否命中该节点 */
  readonly hitCount?: number;                   /** 本次运行命中次数 */
  readonly durationMs?: number;                 /** 本次运行耗时毫秒数 */
  readonly status?: string;                     /** 节点状态摘要 */
  readonly fields: Record<string, unknown>;     /** 核心属性与变量的脱敏键值表 */
  readonly raw?: unknown;                       /** 可选折叠查看的原始脱敏载荷 */
}

/** 运行时基础参数摘要（自动叠加至消息、巡检与推流回放记录）。 */
export interface ArchRuntimeBase {
  readonly bootId: string;                      /** 关联启动 ID */
  readonly version: string;                     /** 平台版本号 */
  readonly host: string;                        /** 监听宿主地址 */
  readonly port: number;                        /** 实际监听端口 */
  readonly dataDirName: string;                 /** 数据目录名称 */
  readonly pluginCount: number;                 /** 已加载插件数 */
  readonly botCount: number;                    /** 已配置机器人数 */
  readonly workspaceCount: number;              /** 已授权工作区数 */
  readonly feishuChannelCount: number;          /** 已启用飞书通道数 */
  readonly webEnabled: boolean;                 /** 网页接口是否启用 */
  readonly recordMode: string;                  /** 轨迹录制模式 */
  readonly startedAt: number;                   /** 启动时间戳 */
}

/** 单条历次运行历史快照记录（4 条链路统一数据结构）。 */
export interface ArchSnapshotRecord {
  readonly id: string;                                     /** 历史记录唯一 ID */
  readonly chainId: ArchSnapshotChainId;                   /** 所属链路 ID */
  readonly label: string;                                  /** 下拉菜单可读标签 */
  readonly summary: string;                                /** 一句话运行摘要 */
  readonly timestamp: number;                              /** 记录生成毫秒时间戳 */
  readonly durationMs?: number;                            /** 总耗时毫秒数 */
  readonly sessionId?: string;                             /** 关联会话 ID */
  readonly version?: string;                               /** 关联版本号 */
  readonly runtimeBase?: ArchRuntimeBase;                  /** 叠加展示的运行时基础参数 */
  readonly hitNodeIds: readonly string[];                  /** 命中的节点 ID 列表 */
  readonly hitEdgeIds: readonly string[];                  /** 经过的连线 ID 列表 */
  readonly nodeValues: Record<string, ArchNodeLiveValue>;  /** 节点 ID → 实时脱敏变量值映射 */
}

/** 插件注册层级分类（正式生产 / 可选扩展 / 测试辅助）。 */
export type ArchPluginTier = 'canonical' | 'extension' | 'test';

/** 单个插件在当前运行实例中的挂载状态。 */
export type ArchPluginMountState = 'ok' | 'failed' | 'unloaded';

/** 插件静态契约只读触点快照（读什么）。 */
export interface PluginContractReadsSnapshot {
  readonly configKeys: readonly string[];    /** 读取的配置键路径列表 */
  readonly envVars: readonly string[];       /** 读取的进程环境变量名列表 */
  readonly tables: readonly string[];        /** 只读查询的数据库表名列表 */
  readonly events: readonly string[];        /** 监听消费的 Cordis 事件名列表 */
}

/** 插件静态契约写入与暴露触点快照（改什么、供什么）。 */
export interface PluginContractWritesSnapshot {
  readonly tables: readonly string[];             /** 建表或写入的数据库表名列表 */
  readonly sessionMetaKeys: readonly string[];    /** 写入或变更的 session.row.meta 键名列表 */
  readonly spawnsSessions: readonly string[];     /** 派生创建的子会话类型列表 */
  readonly events: readonly string[];             /** 主动发射的 Cordis 事件名列表 */
  readonly services: readonly string[];           /** 向 Cordis 容器提供的服务名列表 */
}

/** 插件静态契约对外出口快照（吐什么、挂哪道关口、能否热重载）。 */
export interface PluginContractExitsSnapshot {
  readonly routes: readonly string[];                     /** 注册的 HTTP / SSE / WebSocket 路由列表 */
  readonly tools: readonly string[];                      /** 注册的 AI 工具名列表 */
  readonly gates: readonly string[];                      /** 挂载的核心四关口事件名列表 */
  readonly lifecycle: 'hot-reloadable' | 'restart-only';  /** 热重载生命周期模式 */
}

/** 面向架构画布（ArchCanvas）的单个插件 10 秒速读静态契约快照。 */
export interface PluginContractSnapshot {
  readonly name: string;                           /** 插件唯一标识名称 */
  readonly version: string;                        /** 插件语义化版本号 */
  readonly layer: string;                          /** 插件架构分层（L0~L4 / ext / test / lib） */
  readonly summary: string;                        /** 一句话功能摘要 */
  readonly entryFunction: 'apply';                 /** 固定 Cordis 入口函数名 */
  readonly inject: readonly string[];              /** 强依赖前置服务清单 */
  readonly optionalInject: readonly string[];      /** 可选协同前置服务清单 */
  readonly coreServices: readonly string[];        /** 实际触达的核心骨架服务清单 */
  readonly reads: PluginContractReadsSnapshot;     /** 读入触点清单 */
  readonly writes: PluginContractWritesSnapshot;   /** 写入与暴露触点清单 */
  readonly exits: PluginContractExitsSnapshot;     /** 出口路由、工具、关口与生命周期 */
  readonly cleanup: string;                        /** 卸载清理与资源释放说明 */
}

/** 架构画布快照中单个插件条目的运行态与静态契约聚合摘要。 */
export interface ArchPluginSummary {
  readonly name: string;                       /** 插件唯一标识名称 */
  readonly version: string;                    /** 插件语义化版本号 */
  readonly tier: ArchPluginTier;               /** 插件注册层级（canonical / extension / test） */
  readonly mounted: boolean;                   /** 当前进程是否已挂载启用该插件 */
  readonly state: ArchPluginMountState;        /** 当前挂载状态（ok / failed / unloaded） */
  readonly error?: string;                     /** 挂载失败时的脱敏错误摘要（可选） */
  readonly contract?: PluginContractSnapshot;  /** 插件静态契约 10 秒速读快照（可选） */
}

/** GET ./api/arch/snapshots 架构快照聚合前端返回结果。 */
export interface ArchSnapshotsResult {
  readonly available: boolean;                                                /** 后端快照接口是否可用 */
  readonly ok: boolean;                                                       /** 请求是否成功 */
  readonly generatedAt: number;                                               /** 快照生成时间戳 */
  readonly version: string;                                                   /** 当前后端版本号 */
  readonly recordMode: string;                                                /** 当前录制模式 */
  readonly currentBootId: string;                                             /** 当前启动 ID */
  readonly runtimeBase?: ArchRuntimeBase;                                      /** 当前运行时基础参数 */
  readonly plugins?: readonly ArchPluginSummary[];                             /** 内置插件运行状态与静态契约汇总 */
  readonly pluginContracts?: Readonly<Record<string, PluginContractSnapshot>>; /** 插件名 → 静态契约快速查表 */
  readonly boots: readonly ArchSnapshotRecord[];                              /** 链路 1：历次启动历史 */
  readonly messages: readonly ArchSnapshotRecord[];                           /** 链路 2：历次 #debug 消息回放 */
  readonly patrols: readonly ArchSnapshotRecord[];                            /** 链路 3：历次巡检与派单历史 */
  readonly streams: readonly ArchSnapshotRecord[];                            /** 链路 4：历次日志追踪与推流摘要 */
}

/** 远端友机安全工具枚举。 */
export type PeerToolName =
  | 'list_dir'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'run_command'
  | 'memory_search'
  | 'memory_save'
  | 'kb_search';

/** 远端友机生命周期状态枚举。 */
export type PeerNodeStatus = 'active' | 'paused' | 'revoked';

/** Hub 侧友机节点安全摘要。 */
export interface PeerNodeSummary {
  readonly nodeId: string;                        /** 友机节点唯一 ID */
  readonly displayName: string;                   /** 展示名称 */
  readonly workerId: string;                      /** 绑定协同 Worker ID */
  readonly targetBotId?: string;                  /** 可选强绑定的目标机器人 ID */
  readonly targetBotName?: string;                /** 可选强绑定的目标机器人展示名 */
  readonly status: PeerNodeStatus;                /** 节点启停状态 */
  readonly allowedTools: readonly PeerToolName[]; /** 授权开放工具清单 */
  readonly createdAt: number;                     /** 创建时间戳 */
  readonly updatedAt: number;                     /** 更新时间戳 */
  readonly lastSeenAt: number | null;             /** 最近心跳时间戳 */
  readonly online: boolean;                       /** 是否在线连接 */
  readonly queuedMessages: number;                /** 离线积压消息数 */
}

/** 限时/限次邀请记录。 */
export interface PeerInviteRecord {
  readonly code: string;            /** 随机邀请码 */
  readonly nodeId: string;          /** 目标友机节点 ID */
  readonly targetBotId?: string;    /** 可选绑定的目标机器人 ID */
  readonly targetBotName?: string;  /** 可选绑定的目标机器人展示名 */
  readonly publicBaseUrl: string;   /** Hub 公开根地址 */
  readonly inviteUrl: string;       /** 完整导入邀请 URL */
  readonly expiresAt: number;       /** 过期时间戳 */
  readonly maxUses: number;         /** 最大消费次数 */
  readonly usedCount: number;       /** 已消费次数 */
  readonly revoked: boolean;        /** 是否已作废 */
  readonly createdAt: number;       /** 创建时间戳 */
}

/** Hub 侧工具审计单条记录。 */
export interface PeerToolAuditEntry {
  readonly timestamp: string;                     /** UTC ISO 时间戳 */
  readonly ts: number;                            /** 毫秒时间戳 */
  readonly callId: string;                        /** 调用 ID */
  readonly nodeId: string;                        /** 友机节点 ID */
  readonly tool: PeerToolName;                    /** 调用工具名 */
  readonly args: Record<string, unknown>;         /** 脱敏入参 */
  readonly ok: boolean;                           /** 执行结果状态 */
  readonly durationMs: number;                    /** 执行耗时 */
  readonly outputSnippet: string;                 /** 脱敏结果摘要 */
  readonly error?: string;                        /** 可选错误说明 */
}

/** Hub 侧审计快照响应。 */
export interface PeerNodeAuditSnapshot {
  readonly nodeId: string;                            /** 节点 ID */
  readonly toolAudits: readonly PeerToolAuditEntry[]; /** 工具执行审计条目 */
  readonly chatFiles: readonly string[];              /** 每日聊天 Markdown 文件名 */
  readonly recentChatLines: readonly string[];        /** 最新聊天行列表 */
}

/** Spoke 本地运行态快照。 */
export interface SpokeStatusSnapshot {
  readonly configured: boolean;                   /** 是否已配置有效 Spoke 凭证 */
  readonly mode: 'spoke' | 'unconfigured';        /** 运行模式 */
  readonly nodeId: string;                        /** 当前节点 ID */
  readonly hubUrl: string;                        /** 目标 Hub 地址 */
  readonly targetBotId?: string;                  /** 可选绑定的目标机器人 ID */
  readonly targetBotName?: string;                /** 可选绑定的目标机器人展示名 */
  readonly remoteBotId?: string;                  /** 可选合成远程机器人 ID */
  readonly connected: boolean;                    /** 底层 WS 连接状态 */
  readonly authenticated: boolean;                /** 认证通过状态 */
  readonly reconnectAttempts: number;             /** 重连计数 */
  readonly allowedTools: readonly PeerToolName[]; /** 授权本地工具白名单 */
  readonly workspaceRoot: string;                 /** 授权工作区路径 */
  readonly lastConnectedAt: number | null;        /** 最近连通时间戳 */
  readonly lastError: string;                     /** 最近错误文本 */
  readonly queuedOutboundCount: number;           /** 待发消息队列条数 */
}

/** Spoke 本地聊天消息条目。 */
export interface SpokeMessageEntry {
  readonly id: string;                       /** 消息 ID */
  readonly direction: 'outbound' | 'inbound';/** 消息方向 */
  readonly text: string;                     /** 正文 */
  readonly timestamp: number;                /** 时间戳 */
  readonly delivered: boolean;               /** 投递标志 */
  readonly fromWorker?: string;              /** 来源 Worker */
  readonly replyToMessageId?: string;        /** 关联消息 ID */
}

/** 导入 Spoke 配置结果。 */
export interface ImportSpokeConfigResponse {
  readonly ok: boolean;                           /** 导入成功标志 */
  readonly nodeId: string;                        /** 节点 ID */
  readonly hubUrl: string;                        /** Hub 地址 */
  readonly botId?: string;                        /** 合成的远程机器人 ID（如 remote_friend_assistant） */
  readonly botName?: string;                      /** 合成的远程机器人展示名称 */
  readonly targetBotId?: string;                  /** 可选 Hub 目标机器人 ID */
  readonly targetBotName?: string;                /** 可选 Hub 目标机器人展示名 */
  readonly allowedTools: readonly PeerToolName[]; /** 工具白名单 */
  readonly configPath: string;                    /** 写入路径 */
  readonly backupPath?: string;                   /** 原配置备份路径 */
  readonly status?: SpokeStatusSnapshot;          /** 最新连接快照 */
}

/** 「待阅回复」功能配置快照（GET / PUT ./api/ui/reply-ack/settings）。 */
export interface ReplyAckSettings {
  readonly available: boolean;              /** 服务端是否已挂载 reply-ack 路由 */
  readonly enabled: boolean;                /** 是否开启 AI 回复人工已读确认（默认 false） */
  readonly enabledSince: number | null;     /** 可选起始追踪毫秒时间戳 */
  readonly source: 'db' | 'config';         /** 生效值来源 */
  readonly configDefault: boolean;          /** config.yaml 默认值 */
}

/** 单条未读/待阅 AI 回复问答对条目（GET ./api/replies/unacked）。 */
export interface UnackedReplyItem {
  readonly messageId: string;           /** 消息主键 ID（msg_xxx 或 relay_<id>） */
  readonly sessionId: string;           /** 所属会话 ID */
  readonly sessionTitle: string;        /** 会话摘要标题 */
  readonly botId: string;               /** 内部 Bot ID 或外部 Relay Worker ID */
  readonly botName: string;             /** 内部 Bot 名或外部 AI 展示名 */
  readonly sourceLabel: string;         /** 展示来源标签（如「萧和大管家 · 外部AI」） */
  readonly channel: string;             /** 来源渠道（http / feishu / relay） */
  readonly questionText: string;        /** 用户提问原文 */
  readonly replyText: string;           /** AI 回复原文 */
  readonly createdAt: number;           /** 回复完成毫秒时间戳 */
  readonly isExternalRelay: boolean;    /** 是否来自外部 Relay 节点 */
  readonly workerId?: string;           /** 可选外部 Relay Worker ID */
}

/** 单会话内各条 AI 回复的已读状态引用（用于聊天消息气泡精准渲染勾选徽章）。 */
export interface SessionReplyAckRef {
  readonly messageId: string;           /** 消息主键 ID */
  readonly sessionId: string;           /** 所属会话 ID */
  readonly questionText: string;        /** 用户提问原文 */
  readonly replyText: string;           /** AI 回复原文 */
  readonly createdAt: number;           /** 回复完成毫秒时间戳 */
  readonly acked: boolean;              /** 是否已人工确认已读 */
  readonly ackedAt: number | null;      /** 确认已读毫秒时间戳 */
  readonly isExternalRelay: boolean;    /** 是否来自外部 Relay AI */
  readonly sourceLabel: string;         /** 来源展示标签 */
}

/** GET ./api/replies/unacked 前端查询结果。 */
export interface UnackedRepliesResult {
  readonly available: boolean;                                 /** 服务端是否已挂载该接口 */
  readonly enabled: boolean;                                   /** 当前是否开启待阅确认 */
  readonly enabledSince: number | null;                        /** 起始追踪时间戳 */
  readonly totalCount: number;                                 /** 未读总条数 */
  readonly items: readonly UnackedReplyItem[];                 /** 未读问答对列表（最新在前） */
  readonly ackedMessageIds: readonly string[];                 /** 已确认已读消息 ID 集合 */
  readonly sessionReplies?: readonly SessionReplyAckRef[];     /** 可选指定会话的全部回复已读状态 */
}

/** POST ./api/replies/:messageId/ack 响应结果。 */
export interface AckSingleReplyResult {
  readonly ok: boolean;                 /** 操作成功标志 */
  readonly messageId: string;           /** 消息主键 ID */
  readonly sessionId: string;           /** 所属会话 ID */
  readonly acked: boolean;              /** 更新后的已读状态 */
  readonly ackedAt: number | null;      /** 确认时间戳（撤销为 null） */
  readonly ackedBy: string | null;      /** 操作者标识（撤销为 null） */
}

/** POST ./api/replies/ack-all 响应结果。 */
export interface AckAllRepliesResult {
  readonly ok: boolean;                        /** 操作成功标志 */
  readonly ackedCount: number;                 /** 本次标记已读条数 */
  readonly ackedMessageIds: readonly string[]; /** 本次标记已读消息 ID 列表 */
}
