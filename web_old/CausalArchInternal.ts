/**
 * JimuBots 二级插件内部函数级画布（Level-2 Plugin Internal Canvas）纯数据与自动布局引擎：
 * - 支持全量 8 大插件与公共核心分区下钻，将每个插件内的真实函数/类、存储表/缓存、核心 TS 类型
 *   与对外跨插件连线端口直接绘制到 React Flow 无限画布上，彻底告别“只能在侧栏列表翻找函数”；
 * - 针对 `feishu` 飞书通道插件精雕细琢 5 大内部子区 + 全部 27 个真实函数 + 6 存储表 + 12 核心类型
 *   + 对外跨区端口的端到端调用链路有向无碰撞连线；
 * - 其余 7 个分区基于真实蓝图确定性生成零重叠多泳道内部画布，并支持实时运行变量快照叠加与因果聚焦高亮。
 */
import type * as xyflow from '@xyflow/react';
import * as zonesData from './CausalArchZones.ts';
import type * as types from './Types.ts';

/** 传入内部画布构建器的插件分区基础信息契约（解除双向循环依赖）。 */
export interface InternalZoneMetaInput {
  readonly id: zonesData.BlueprintZoneId;    /** 分区唯一 ID */
  readonly title: string;                    /** 中文主标 */
  readonly dirPath: string;                  /** 源码目录路径 */
  readonly color: string;                    /** 主题边框色 */
  readonly softBg: string;                   /** 半透明底色 */
}

/** 传入内部画布构建器的跨区连线摘要契约。 */
export interface InternalPortEdgeSummary {
  readonly edgeId: string;                              /** 概览连线 ID */
  readonly label: string;                               /** 动作动词标签 */
  readonly condition: string;                           /** 触发条件说明 */
  readonly payloadDesc: string;                         /** 传输载荷说明 */
  readonly sourceNodeId: string;                        /** 概览源节点 ID */
  readonly sourceNodeTitle: string;                     /** 概览源节点标题 */
  readonly sourceZoneId: zonesData.BlueprintZoneId;     /** 概览源分区 ID */
  readonly targetNodeId: string;                        /** 概览目标节点 ID */
  readonly targetNodeTitle: string;                     /** 概览目标节点标题 */
  readonly targetZoneId: zonesData.BlueprintZoneId;     /** 概览目标分区 ID */
  readonly peerZone?: InternalZoneMetaInput;            /** 对端分区元信息 */
}

/** 二级内部画布统一上下文入参（#783 单对象入参）。 */
export interface BuildPluginInternalGraphContextInput {
  readonly zoneSpec: InternalZoneMetaInput;                    /** 当前分区基础信息 */
  readonly incoming: readonly InternalPortEdgeSummary[];       /** 入站跨插件边摘要 */
  readonly outgoing: readonly InternalPortEdgeSummary[];       /** 出站跨插件边摘要 */
}

/** 二级插件内部画布卡片分类（函数 / 存储表 / TS 类型 / 跨区端口）。 */
export type InternalNodeKind = 'fn' | 'table' | 'type' | 'port';

/** 内部画布子分区虚线容器规格。 */
export interface InternalSubZoneSpec {
  readonly id: string;          /** 子分区唯一标识 */
  readonly title: string;       /** 中文子分区名称 */
  readonly subtitle: string;    /** 源码文件名或子域说明 */
  readonly color: string;       /** 子分区强调色 */
  readonly softBg: string;      /** 子分区半透明底色 */
  readonly bounds: {
    readonly x: number;         /** 左上角 X */
    readonly y: number;         /** 左上角 Y */
    readonly width: number;     /** 容器宽度 */
    readonly height: number;    /** 容器高度 */
  };                            /** 画布绝对包围盒 */
}

/** 二级内部画布单个实体卡片定义。 */
export interface InternalGraphNode {
  readonly id: string;                             /** 卡片唯一 ID（如 `feishu:fn:FeishuService.connect`） */
  readonly zoneId: zonesData.BlueprintZoneId;      /** 所属插件分区 ID */
  readonly subZoneId: string;                      /** 所属内部子分区 ID */
  readonly kind: InternalNodeKind;                 /** 视觉卡片种类（fn / table / type / port） */
  readonly badgeLabel: string;                     /** 角标短码（FN / TABLE / TYPE / PORT） */
  readonly title: string;                          /** 大白话中文主标题或实体简称 */
  readonly symbolName: string;                     /** 完整源码函数/表/类型名称 */
  readonly filePath: string;                       /** 源码文件或存储位置 */
  readonly summary: string;                        /** 作用简述（画布内紧凑 1~2 行展示） */
  readonly signatureOrHint: string;                /** 完整签名、存储路径或字段预览 */
  readonly ioHint: string;                         /** 输入→输出简明脚标 */
  readonly color: string;                          /** 卡片强调色 */
  readonly softBg: string;                         /** 卡片柔和底色 */
  readonly position: {
    readonly x: number;                            /** 画布左上角 X */
    readonly y: number;                            /** 画布左上角 Y */
  };                                               /** 画布绝对坐标 */
  readonly linkedOverviewNodeId?: string;          /** 一级全景图对应节点 ID */
  readonly peerZoneId?: zonesData.BlueprintZoneId; /** 跨区端口对端插件分区 ID */
  readonly peerEdgeId?: string;                    /** 一级全景图对应跨区连线 ID */
  readonly portDirection?: 'in' | 'out';           /** 外部端口方向 */
  readonly fnSpec?: zonesData.PluginFunctionSpec;  /** 关联函数蓝图完整定义 */
  readonly tableSpec?: zonesData.PluginTableSpec;  /** 关联存储表蓝图完整定义 */
  readonly typeSpec?: zonesData.PluginTypeSpec;    /** 关联 TS 类型蓝图完整定义 */
  readonly portCondition?: string;                 /** 跨区端口触发条件详情 */
  readonly portPayload?: string;                   /** 跨区端口传递载荷说明 */
}

/** 二级内部画布有向连线定义（函数调用链、数据读写或跨区端口流向）。 */
export interface InternalGraphEdge {
  readonly id: string;                                                        /** 连线唯一 ID */
  readonly source: string;                                                    /** 上游卡片 ID */
  readonly target: string;                                                    /** 下游卡片 ID */
  readonly label: string;                                                     /** 走廊动作动词标签 */
  readonly condition: string;                                                 /** 调用或触发条件说明 */
  readonly payloadDesc: string;                                               /** 沿边传递的参数/返回值/存储键 */
  readonly color: string;                                                     /** 连线颜色 */
  readonly isCrossPort?: boolean;                                             /** 是否连接对外端口 */
  readonly isDataAccess?: boolean;                                            /** 是否连接数据表/类型 */
  readonly sourceHandle?: string;                                             /** 源连接桩 ID */
  readonly targetHandle?: string;                                             /** 目标连接桩 ID */
  readonly waypoints?: readonly { readonly x: number; readonly y: number }[]; /** 绕卡走廊拐点 */
  readonly labelPoint?: { readonly x: number; readonly y: number };           /** 显式无碰撞标签锚点 */
}

/** 单个插件完整内部画布拓扑模型。 */
export interface PluginInternalGraph {
  readonly zoneId: zonesData.BlueprintZoneId;       /** 所属插件分区 ID */
  readonly subZones: readonly InternalSubZoneSpec[]; /** 子分区底框列表 */
  readonly nodes: readonly InternalGraphNode[];      /** 全部内部卡片 */
  readonly edges: readonly InternalGraphEdge[];      /** 全部有向调用/数据连线 */
  readonly stats: {
    readonly functionCount: number;                  /** 函数卡片数 */
    readonly tableCount: number;                     /** 存储表/缓存卡片数 */
    readonly typeCount: number;                      /** TS 类型卡片数 */
    readonly portCount: number;                      /** 对外端口卡片数 */
  };                                                 /** 分区内部规模统计 */
}

/** React Flow 二级子分区底框渲染载荷。 */
export interface InternalSubZoneFlowData extends Record<string, unknown> {
  readonly subZone: InternalSubZoneSpec; /** 子分区规格 */
  readonly memberCount: number;          /** 子区内包含的卡片数量 */
}

/** React Flow 二级内部卡片渲染载荷。 */
export interface InternalCardFlowData extends Record<string, unknown> {
  readonly card: InternalGraphNode;                /** 内部卡片规格 */
  readonly dimmed: boolean;                        /** 是否处于非聚焦淡出态 */
  readonly opacity: number;                        /** 卡片透明度 */
  readonly isSelected: boolean;                    /** 是否当前选中 */
  readonly isSearchMatch: boolean;                 /** 是否命中搜索 */
  readonly isLiveHit: boolean;                     /** 对应概览节点是否命中回放 */
  readonly liveBadgeText: string;                  /** 回放命中角标文案 */
  readonly pendingReqCount: number;                /** 针对该卡片的待处理需求数 */
  readonly relationRole: 'none' | 'focus' | 'upstream' | 'downstream'; /** 上下游因果关系角标 */
}

/** React Flow 二级内部连线渲染载荷。 */
export interface InternalEdgeFlowData extends Record<string, unknown> {
  readonly edge: InternalGraphEdge;  /** 内部连线规格 */
  readonly strokeColor: string;      /** 边描边与胶囊强调色 */
  readonly dimmed: boolean;          /** 是否处于非聚焦淡出态 */
  readonly opacity: number;          /** 边与标签透明度 */
  readonly highlighted: boolean;     /** 是否高亮强调 */
  readonly isSelected: boolean;      /** 是否当前选中 */
}

/** 内部画布 4 类卡片统一视觉包围盒尺寸表（供正交路径与防重叠单测校验，禁用 switch）。 */
export const INTERNAL_CARD_RENDER_BOX: Readonly<
  Record<InternalNodeKind, { readonly width: number; readonly height: number }>
> = {
  fn: { width: 244, height: 132 },
  table: { width: 256, height: 156 },
  type: { width: 244, height: 132 },
  port: { width: 256, height: 132 },
};

/** 内部画布卡片角标编码查表（JM003 禁用 switch）。 */
const INTERNAL_KIND_BADGE: Readonly<Record<InternalNodeKind, string>> = {
  fn: 'FN',
  table: 'TABLE',
  type: 'TYPE',
  port: 'PORT',
};

/** 内部画布卡片中文说明与主题色查表（JM003 禁用 switch）。 */
export const INTERNAL_KIND_META: Readonly<
  Record<
    InternalNodeKind,
    { readonly label: string; readonly color: string; readonly softBg: string }
  >
> = {
  fn: {
    label: '源码函数 / 类',
    color: '#14b8a6',
    softBg: 'rgba(20, 184, 166, 0.14)',
  },
  table: {
    label: '存储表 / 缓存',
    color: '#3b82f6',
    softBg: 'rgba(59, 130, 246, 0.14)',
  },
  type: {
    label: 'TS 核心类型',
    color: '#06b6d4',
    softBg: 'rgba(6, 182, 212, 0.14)',
  },
  port: {
    label: '跨插件端口',
    color: '#a855f7',
    softBg: 'rgba(168, 85, 247, 0.14)',
  },
};

/** 飞书内部画布 27 个函数与 3 个子区网格槽位映射（严格覆盖全量 27 函数，零遗漏）。 */
interface FeishuSlotPlacement {
  readonly subZoneId: string;    /** 所属子分区 ID */
  readonly col: number;          /** 子区内列号（0..2） */
  readonly row: number;          /** 子区内行号（0..2） */
  readonly shortTitle: string;   /** 卡片中文主标 */
  readonly ioHint: string;       /** 简明输入→输出脚标 */
}

/** 飞书 27 个函数在画布上的精确布局槽位查表。 */
const FEISHU_FN_PLACEMENTS: Readonly<Record<string, FeishuSlotPlacement>> = {
  LarkSdkTransport: {
    subZoneId: 'sub-feishu-ingress',
    col: 0,
    row: 0,
    shortTitle: 'SDK 长连接与资源传输层',
    ioHint: 'appId/Secret → WSClient & OpenAPI',
  },
  'FeishuService.connect': {
    subZoneId: 'sub-feishu-ingress',
    col: 1,
    row: 0,
    shortTitle: '多应用并发拉起长连接',
    ioHint: 'enabled apps[] → 连通态就绪',
  },
  'FeishuService.disconnect': {
    subZoneId: 'sub-feishu-ingress',
    col: 2,
    row: 0,
    shortTitle: '断开并回收全量长连接',
    ioHint: 'dispose/API → force close WS',
  },
  'FeishuService.reloadFromConfig': {
    subZoneId: 'sub-feishu-ingress',
    col: 0,
    row: 1,
    shortTitle: '配置热重载增量重连',
    ioHint: 'config/reloaded → 更新名单重连',
  },
  'FeishuService.resolveSendTargetApp / resolveInboundAppRuntime': {
    subZoneId: 'sub-feishu-ingress',
    col: 1,
    row: 1,
    shortTitle: '多应用防串号精准定位',
    ioHint: 'appId/session/chat → AppRuntime',
  },
  'FeishuService.isMessageSeen / recordSeenMessage / pruneExpiredSeenMessages': {
    subZoneId: 'sub-feishu-ingress',
    col: 2,
    row: 1,
    shortTitle: 'TTL+LRU 幂等消息去重',
    ioHint: 'appId::msgId → 600s/2000去重',
  },
  'FeishuService.handleInboundEvent': {
    subZoneId: 'sub-feishu-ingress',
    col: 0,
    row: 2,
    shortTitle: '单入口入站门禁总闸',
    ioHint: 'ReceiveEvent → 放行/去重/入队',
  },
  'FeishuService.handleImmediateStopCommand': {
    subZoneId: 'sub-feishu-ingress',
    col: 1,
    row: 2,
    shortTitle: '/stop 免排队瞬间中止',
    ioHint: '/stop|/停 → 中断推理清表情',
  },
  'FeishuService.handleMessageRecalledEvent': {
    subZoneId: 'sub-feishu-ingress',
    col: 2,
    row: 2,
    shortTitle: '消息撤回联动中止执行',
    ioHint: 'recalled_v1 → 中止活跃会话',
  },
  parseFeishuMessageBody: {
    subZoneId: 'sub-feishu-media',
    col: 0,
    row: 0,
    shortTitle: '全类型消息体与媒体解析',
    ioHint: 'text/post/media → Body+MediaRefs',
  },
  extractFeishuMessageText: {
    subZoneId: 'sub-feishu-media',
    col: 1,
    row: 0,
    shortTitle: '纯化正文与 @ 提及清洗',
    ioHint: 'mentions[] → 剔除 @机器人',
  },
  'FeishuService.fetchQuotedParentContext': {
    subZoneId: 'sub-feishu-media',
    col: 2,
    row: 0,
    shortTitle: '拉取引用回复原消息上下文',
    ioHint: 'parent_id → 【回复的消息】前缀',
  },
  'FeishuService.expandMergeForwardText': {
    subZoneId: 'sub-feishu-media',
    col: 0,
    row: 1,
    shortTitle: '合并转发子消息树展开',
    ioHint: 'merge_forward → 多行合并正文',
  },
  'FeishuService.downloadAndSaveMediaRefs': {
    subZoneId: 'sub-feishu-media',
    col: 1,
    row: 1,
    shortTitle: '32MB 媒体下载沙箱落盘',
    ioHint: 'file_key → inbox/YYYY-MM-DD/*',
  },
  'FeishuService.getOrCreateChatSession / rotateChatSession': {
    subZoneId: 'sub-feishu-media',
    col: 2,
    row: 1,
    shortTitle: '应用聊天↔持久会话映射',
    ioHint: 'appId::chatId → sessionId',
  },
  'FeishuService.processChatMessageLocked': {
    subZoneId: 'sub-feishu-media',
    col: 0,
    row: 2,
    shortTitle: '串行队列执行与总线分发',
    ioHint: 'chatQueue → after-receive/bots',
  },
  'FeishuService.tryAddTypingReaction / withdrawPendingTypingForReply': {
    subZoneId: 'sub-feishu-media',
    col: 1,
    row: 2,
    shortTitle: 'Typing 敲键盘表情生命周期',
    ioHint: '入站挂表情 → 回复/异常即撤',
  },
  'FeishuService.createPairingCode': {
    subZoneId: 'sub-feishu-media',
    col: 2,
    row: 2,
    shortTitle: '生成 5 分钟一次性配对码',
    ioHint: '管理请求 → PAIR-XXXXXXXX',
  },
  'FeishuService.handleChannelSendEvent': {
    subZoneId: 'sub-feishu-egress',
    col: 0,
    row: 0,
    shortTitle: '监听 channel/send 回传入口',
    ioHint: 'channel=feishu → sendReply+清表情',
  },
  'sanitizeFeishuOutboundText / sanitizeSecretText': {
    subZoneId: 'sub-feishu-egress',
    col: 1,
    row: 0,
    shortTitle: '出站去 Markdown 与密钥脱敏',
    ioHint: 'rawText → 清洗格式/秘钥打码',
  },
  splitTextByUtf8Bytes: {
    subZoneId: 'sub-feishu-egress',
    col: 2,
    row: 0,
    shortTitle: 'UTF-8 4000B 智能换行分段',
    ioHint: 'longText → <=4000B chunks[]',
  },
  'FeishuService.sendReply': {
    subZoneId: 'sub-feishu-egress',
    col: 0,
    row: 1,
    shortTitle: '防串号分段文本回传投递',
    ioHint: 'SendReplyInput → OpenAPI 发送',
  },
  'FeishuService.sendFile': {
    subZoneId: 'sub-feishu-egress',
    col: 1,
    row: 1,
    shortTitle: '沙箱路径文件上传并发送',
    ioHint: 'filePath/Buffer → file_key 消息',
  },
  'FeishuService.recallMessage': {
    subZoneId: 'sub-feishu-egress',
    col: 2,
    row: 1,
    shortTitle: '撤回已发送飞书占位/错发消息',
    ioHint: 'messageId → OpenAPI delete',
  },
  'FeishuService.getStatus': {
    subZoneId: 'sub-feishu-egress',
    col: 0,
    row: 2,
    shortTitle: '聚合无密钥多应用健康状态',
    ioHint: 'runtimeState → StatusSnapshot',
  },
  'FeishuService.registerRoutes': {
    subZoneId: 'sub-feishu-egress',
    col: 1,
    row: 2,
    shortTitle: '挂载飞书 HTTP 状态与发信路由',
    ioHint: 'Fastify → /status /send /pair',
  },
  'FeishuService.registerFeishuTools / assertSessionAuthorizedForFeishuTool': {
    subZoneId: 'sub-feishu-egress',
    col: 2,
    row: 2,
    shortTitle: '注册飞书收发工具与权限校验',
    ioHint: 'Tools → feishu_send_file/recall',
  },
};

/** 飞书内部 3 大函数子分区 X 起点查表（避免 switch）。 */
const FEISHU_SUBZONE_X_ORIGIN: Readonly<Record<string, number>> = {
  'sub-feishu-ingress': 40,
  'sub-feishu-media': 1300,
  'sub-feishu-egress': 2560,
};

/** 飞书内部连接边（含手动调优的走廊 waypoints 与零碰撞 labelPoint）。 */
const FEISHU_CURATED_EDGES: readonly Omit<InternalGraphEdge, 'color'>[] = [
  {
    id: 'fi-e1',
    source: 'feishu:fn:LarkSdkTransport',
    target: 'feishu:fn:FeishuService.connect',
    label: 'WSClient 建连',
    condition: '应用配置 enabled=true 且凭证非空',
    payloadDesc: 'FeishuTransportStartInput（onMessage / onRecalled）',
    labelPoint: { x: 408, y: 180 },
  },
  {
    id: 'fi-e2',
    source: 'feishu:fn:FeishuService.connect',
    target: 'feishu:fn:FeishuService.disconnect',
    label: '卸载关闭连接',
    condition: '插件 dispose 或用户手动断开长连接',
    payloadDesc: 'force close WSClient 并置 connected=false',
    labelPoint: { x: 828, y: 180 },
  },
  {
    id: 'fi-e3',
    source: 'feishu:fn:FeishuService.reloadFromConfig',
    target: 'feishu:fn:FeishuService.connect',
    label: '配置变更重连',
    condition: 'config/reloaded 广播更新 apps[] 或白名单',
    payloadDesc: '重新归一化 NormalizedFeishuConfig 并增量重启',
    sourceHandle: undefined,
    targetHandle: undefined,
    waypoints: [
      { x: 408, y: 392 },
      { x: 408, y: 180 },
    ],
    labelPoint: { x: 408, y: 286 },
  },
  {
    id: 'fi-e4',
    source: 'feishu:fn:LarkSdkTransport',
    target: 'feishu:fn:FeishuService.handleInboundEvent',
    label: 'receive_v1 入站',
    condition: 'WSClient 收到飞书长连接消息推送立即回调',
    payloadDesc: 'FeishuReceiveMessageEvent + boundAppId',
    sourceHandle: 'bottom-out',
    targetHandle: 'left-out',
    waypoints: [
      { x: 198, y: 286 },
      { x: 56, y: 286 },
      { x: 56, y: 604 },
    ],
    labelPoint: { x: 152, y: 286 },
  },
  {
    id: 'fi-e5',
    source: 'feishu:fn:FeishuService.handleInboundEvent',
    target: 'feishu:fn:FeishuService.resolveSendTargetApp / resolveInboundAppRuntime',
    label: '归属应用定位',
    condition: '按 boundAppId 或 event.app_id 查找活跃槽位',
    payloadDesc: 'FeishuAppRuntime（含独立配置与已发现 botOpenId）',
    waypoints: [
      { x: 408, y: 604 },
      { x: 408, y: 392 },
    ],
    labelPoint: { x: 408, y: 498 },
  },
  {
    id: 'fi-e6',
    source: 'feishu:fn:FeishuService.resolveSendTargetApp / resolveInboundAppRuntime',
    target: 'feishu:fn:FeishuService.isMessageSeen / recordSeenMessage / pruneExpiredSeenMessages',
    label: 'TTL LRU 去重',
    condition: '提取 (appId, message_id) 复合键先判在途与历史窗口',
    payloadDesc: 'dedupKey = `${appId}::${messageId}`',
    labelPoint: { x: 828, y: 392 },
  },
  {
    id: 'fi-e7',
    source: 'feishu:fn:FeishuService.handleInboundEvent',
    target: 'feishu:fn:FeishuService.handleImmediateStopCommand',
    label: '/stop 免队插队',
    condition: '检测到 /stop 或 /停 指令，跳过串行队列锁',
    payloadDesc: '立刻中止活跃生成并撤回 Typing 表情',
    labelPoint: { x: 408, y: 604 },
  },
  {
    id: 'fi-e8',
    source: 'feishu:fn:FeishuService.handleMessageRecalledEvent',
    target: 'feishu:fn:FeishuService.handleImmediateStopCommand',
    label: '撤回联动中止',
    condition: 'im.message.recalled_v1 命中活跃会话或 Relay',
    payloadDesc: 'messageId -> abortSession & clean pendingTyping',
    sourceHandle: 'left-out',
    targetHandle: 'right-in',
    labelPoint: { x: 828, y: 604 },
  },
  {
    id: 'fi-e9',
    source: 'feishu:fn:FeishuService.handleInboundEvent',
    target: 'feishu:fn:FeishuService.processChatMessageLocked',
    label: 'chatQueue 串行',
    condition: '通过自回环、配对、白名单检验后按聊天建锁排队',
    payloadDesc: 'queueKey = `${appId}::${chatId}` 锁内上下文',
    sourceHandle: 'bottom-out',
    targetHandle: 'bottom-in',
    waypoints: [
      { x: 198, y: 706 },
      { x: 1458, y: 706 },
    ],
    labelPoint: { x: 1090, y: 706 },
  },
  {
    id: 'fi-e10',
    source: 'feishu:fn:FeishuService.handleInboundEvent',
    target: 'feishu:fn:parseFeishuMessageBody',
    label: '解析正文与媒体',
    condition: '拆解 JSON 正文与 mentions / mediaRefs 引用',
    payloadDesc: 'ExtractMessageTextInput → ParsedFeishuMessageBody',
    waypoints: [
      { x: 360, y: 604 },
      { x: 360, y: 706 },
      { x: 1244, y: 706 },
      { x: 1244, y: 180 },
    ],
    labelPoint: { x: 1244, y: 392 },
  },
  {
    id: 'fi-e11',
    source: 'feishu:fn:parseFeishuMessageBody',
    target: 'feishu:fn:extractFeishuMessageText',
    label: '剥离 @ 提及',
    condition: '降序替换 @_user_N 与机器人自身 @ 占位',
    payloadDesc: '纯化后的 cleanText 文本串',
    labelPoint: { x: 1668, y: 180 },
  },
  {
    id: 'fi-e12',
    source: 'feishu:fn:extractFeishuMessageText',
    target: 'feishu:fn:FeishuService.fetchQuotedParentContext',
    label: '拉取引用原帖',
    condition: 'event.message.parent_id 非空时回溯原消息',
    payloadDesc: '【回复的消息：...】前缀与引用附件',
    labelPoint: { x: 2088, y: 180 },
  },
  {
    id: 'fi-e13',
    source: 'feishu:fn:parseFeishuMessageBody',
    target: 'feishu:fn:FeishuService.expandMergeForwardText',
    label: '展开转发子帖',
    condition: 'message_type === merge_forward 且支持 getMessage',
    payloadDesc: '子消息发信人与文本树形展开摘要',
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    labelPoint: { x: 1458, y: 286 },
  },
  {
    id: 'fi-e14',
    source: 'feishu:fn:FeishuService.expandMergeForwardText',
    target: 'feishu:fn:FeishuService.downloadAndSaveMediaRefs',
    label: '32MB 下载落盘',
    condition: '存在 image / file / audio / media 引用清单',
    payloadDesc: '安全文件名 + SHA256 + FeishuInboundAttachment[]',
    labelPoint: { x: 1668, y: 392 },
  },
  {
    id: 'fi-e15',
    source: 'feishu:fn:FeishuService.downloadAndSaveMediaRefs',
    target: 'feishu:fn:FeishuService.getOrCreateChatSession / rotateChatSession',
    label: '绑定会话映射',
    condition: '按 /new 判断新建或复用 `${appId}::${chatId}`',
    payloadDesc: '稳定持久化 ses_feishu_* 会话标识',
    labelPoint: { x: 2088, y: 392 },
  },
  {
    id: 'fi-e16',
    source: 'feishu:fn:FeishuService.downloadAndSaveMediaRefs',
    target: 'feishu:fn:FeishuService.processChatMessageLocked',
    label: '注入附件上下文',
    condition: '媒体与引用上下文汇入锁定后的处理闭包',
    payloadDesc: 'afterReceiveEvent.text + attachments[]',
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    waypoints: [
      { x: 1878, y: 498 },
      { x: 1458, y: 498 },
    ],
    labelPoint: { x: 1668, y: 498 },
  },
  {
    id: 'fi-e17',
    source: 'feishu:fn:FeishuService.processChatMessageLocked',
    target: 'feishu:fn:FeishuService.tryAddTypingReaction / withdrawPendingTypingForReply',
    label: '挂载输入表情',
    condition: '收到合法消息立刻挂 Typing 表情提示正在处理',
    payloadDesc: 'reactionId（直投结束或移交 Relay 送达后撤回）',
    labelPoint: { x: 1668, y: 604 },
  },
  {
    id: 'fi-e18',
    source: 'feishu:fn:FeishuService.createPairingCode',
    target: 'feishu:fn:FeishuService.processChatMessageLocked',
    label: '/pair 一次性认主',
    condition: '控制台签发 PAIR-XXXXXXXX 后入站常量时间核销',
    payloadDesc: 'paired-owners.json 永久写入发送者 open_id',
    sourceHandle: 'bottom-out',
    targetHandle: 'bottom-in',
    waypoints: [
      { x: 2298, y: 706 },
      { x: 1500, y: 706 },
    ],
    labelPoint: { x: 1960, y: 706 },
  },
  {
    id: 'fi-e19',
    source: 'feishu:fn:FeishuService.processChatMessageLocked',
    target: 'feishu:port:out:collab',
    label: '广播 after-receive',
    condition: '上下文装配完备后触发 ctx.serial(channel/after-receive)',
    payloadDesc: 'FeishuAfterReceiveEvent（isOwner / botId / attachments）',
    isCrossPort: true,
    waypoints: [
      { x: 1630, y: 604 },
      { x: 1630, y: 760 },
      { x: 3180, y: 760 },
      { x: 3180, y: 972 },
    ],
    labelPoint: { x: 2940, y: 760 },
  },
  {
    id: 'fi-e20',
    source: 'feishu:port:in:collab',
    target: 'feishu:fn:FeishuService.handleChannelSendEvent',
    label: 'channel/send 回传',
    condition: '下游协同/转发任务生成答复或进度回执',
    payloadDesc: 'FeishuChannelSendPayload(channel=feishu)',
    isCrossPort: true,
    sourceHandle: 'left-out',
    waypoints: [
      { x: 2516, y: 972 },
      { x: 2516, y: 180 },
    ],
    labelPoint: { x: 2516, y: 498 },
  },
  {
    id: 'fi-e21',
    source: 'feishu:fn:FeishuService.handleChannelSendEvent',
    target: 'feishu:fn:sanitizeFeishuOutboundText / sanitizeSecretText',
    label: '去符号与秘钥脱敏',
    condition: '投递飞书纯文本客户端前执行格式与密钥净化',
    payloadDesc: '剔除 ** / ### / 代码块，屏蔽 appSecret/Bearer',
    labelPoint: { x: 2928, y: 180 },
  },
  {
    id: 'fi-e22',
    source: 'feishu:fn:sanitizeFeishuOutboundText / sanitizeSecretText',
    target: 'feishu:fn:splitTextByUtf8Bytes',
    label: '4000B 智能分段',
    condition: '计算 UTF-8 字节长度超限按换行码点切分',
    payloadDesc: 'chunks[]（每片 <= maxReplyBytes <= 4000）',
    labelPoint: { x: 3348, y: 180 },
  },
  {
    id: 'fi-e23',
    source: 'feishu:fn:FeishuService.handleChannelSendEvent',
    target: 'feishu:fn:FeishuService.sendReply',
    label: '按 appId 锁定发送',
    condition: '优先显式 appId -> sessionToApp -> chatToApp',
    payloadDesc: 'SendReplyInput → 分片发往飞书 OpenAPI',
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    labelPoint: { x: 2718, y: 286 },
  },
  {
    id: 'fi-e24',
    source: 'feishu:fn:splitTextByUtf8Bytes',
    target: 'feishu:fn:FeishuService.sendReply',
    label: '逐段投递回复',
    condition: '仅首段附带 replyToMessageId，后续段落顺接直发',
    payloadDesc: 'SendReplyResult（chunks[] + messageIds[]）',
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    waypoints: [
      { x: 3558, y: 286 },
      { x: 2770, y: 286 },
    ],
    labelPoint: { x: 3138, y: 286 },
  },
  {
    id: 'fi-e25',
    source: 'feishu:fn:FeishuService.sendReply',
    target: 'feishu:fn:FeishuService.sendFile',
    label: '上传发送附件',
    condition: '工具或接口主动向飞书聊天推送本地文件/图片',
    payloadDesc: '32MB 内校验目录并经 im.v1.file.create 发送',
    labelPoint: { x: 2928, y: 392 },
  },
  {
    id: 'fi-e26',
    source: 'feishu:fn:FeishuService.sendFile',
    target: 'feishu:fn:FeishuService.recallMessage',
    label: '撤回错发或占位',
    condition: 'Relay 替换占位文本或工具触发消息撤回',
    payloadDesc: 'messageId -> client.im.v1.message.delete',
    labelPoint: { x: 3348, y: 392 },
  },
  {
    id: 'fi-e27',
    source: 'feishu:fn:FeishuService.getStatus',
    target: 'feishu:fn:FeishuService.registerRoutes',
    label: '暴露 HTTP 接口',
    condition: '服务器就绪挂载 /api/feishu/status /send /pairing-code',
    payloadDesc: '脱敏状态快照与鉴权后发信端点',
    labelPoint: { x: 2928, y: 604 },
  },
  {
    id: 'fi-e28',
    source: 'feishu:fn:FeishuService.registerRoutes',
    target: 'feishu:fn:FeishuService.registerFeishuTools / assertSessionAuthorizedForFeishuTool',
    label: '注册 AI 收发工具',
    condition: '注册 feishu_recall 与 feishu_send_file 至工具注册表',
    payloadDesc: '限主人会话调用，保护数据目录安全读取',
    labelPoint: { x: 3348, y: 604 },
  },
  {
    id: 'fi-e29',
    source: 'feishu:fn:FeishuService.getOrCreateChatSession / rotateChatSession',
    target: 'feishu:table:chat-sessions.json',
    label: '读写会话映射表',
    condition: '初始化载入与新建会话原子落盘持久化',
    payloadDesc: '${appId}::${chatId} -> sessionId JSON',
    isDataAccess: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    waypoints: [
      { x: 2298, y: 788 },
      { x: 204, y: 788 },
    ],
    labelPoint: { x: 640, y: 788 },
  },
  {
    id: 'fi-e30',
    source: 'feishu:fn:FeishuService.isMessageSeen / recordSeenMessage / pruneExpiredSeenMessages',
    target: 'feishu:table:seenMessageIds & inFlightMessageIds',
    label: '写入幂等去重集',
    condition: '消息入站记录时间戳并在 1~60s 定时器清过期条目',
    payloadDesc: 'Map<`${appId}::${messageId}`, number>',
    isDataAccess: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    waypoints: [
      { x: 1038, y: 788 },
      { x: 1404, y: 788 },
    ],
    labelPoint: { x: 1404, y: 788 },
  },
  {
    id: 'fi-e31',
    source: 'feishu:port:out:collab',
    target: 'feishu:fn:FeishuService.registerFeishuTools / assertSessionAuthorizedForFeishuTool',
    label: '工作会话权限核验',
    condition: '前台/后台会话执行飞书发件工具前校验归属主身份',
    payloadDesc: 'assertSessionAuthorizedForFeishuTool(session)',
    isCrossPort: true,
    sourceHandle: 'top-in',
    targetHandle: 'bottom-out',
    waypoints: [
      { x: 3636, y: 972 },
      { x: 3636, y: 696 },
      { x: 3558, y: 696 },
    ],
    labelPoint: { x: 3558, y: 706 },
  },
];

/**
 * 裁剪紧凑的文件名短标签（供二级画布卡片角标显示）。
 * @param rawPath 完整相对路径或存储位置描述。
 * @returns 紧凑展示名称。
 */
function toCompactPathLabel(rawPath: string): string {
  const clean = rawPath.trim();
  const parts = clean.split('/');
  if (parts.length <= 2) return clean;

  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * 依据全区蓝图与外部传入连线构建「飞书通道插件」金标级内部函数画布：
 * 5 个清晰内部子分区、全部 27 个函数、6 张存储表/缓存、12 个 TS 核心类型与跨区端口。
 * @param input 单对象入参（分区基础信息与入站/出站跨区连线摘要）。
 * @returns 飞书插件完整内部画布拓扑。
 */
export function buildFeishuInternalGraphFromContext(input: BuildPluginInternalGraphContextInput): PluginInternalGraph {
  const blueprint = zonesData.getZoneBlueprint('feishu');

  const subZones: InternalSubZoneSpec[] = [
    {
      id: 'sub-feishu-ingress',
      title: '1. 入站长连接、配置重载与幂等防重门禁',
      subtitle: 'src/plugins/feishu/Transport.ts & index.ts (9 函数)',
      color: '#06b6d4',
      softBg: 'rgba(6, 182, 212, 0.08)',
      bounds: { x: 40, y: 40, width: 1180, height: 700 },
    },
    {
      id: 'sub-feishu-media',
      title: '2. 富文本正文提取、媒体沙箱与串行队列调度',
      subtitle: 'src/plugins/feishu/Transport.ts & index.ts (9 函数)',
      color: '#14b8a6',
      softBg: 'rgba(20, 184, 166, 0.08)',
      bounds: { x: 1300, y: 40, width: 1180, height: 700 },
    },
    {
      id: 'sub-feishu-egress',
      title: '3. 出站防串号、分段脱敏与 HTTP/工具注册',
      subtitle: 'src/plugins/feishu/index.ts & Transport.ts (9 函数)',
      color: '#f59e0b',
      softBg: 'rgba(245, 158, 11, 0.08)',
      bounds: { x: 2560, y: 40, width: 1180, height: 700 },
    },
    {
      id: 'sub-feishu-state',
      title: '4. 持久化存储文件、内存 LRU 缓存与核心 TS 契约类型',
      subtitle: '<dataDir>/channels/feishu/ · index.ts & Transport.ts (6 表 + 12 类型)',
      color: '#3b82f6',
      softBg: 'rgba(59, 130, 246, 0.07)',
      bounds: { x: 40, y: 830, width: 2440, height: 720 },
    },
    {
      id: 'sub-feishu-ports',
      title: '5. 对外跨插件连线端口 (点击即可钻入对端插件)',
      subtitle: 'Incoming / Outgoing External Ports',
      color: '#a855f7',
      softBg: 'rgba(168, 85, 247, 0.08)',
      bounds: { x: 2560, y: 830, width: 1180, height: 720 },
    },
  ];

  const nodes: InternalGraphNode[] = [];
  const fnMeta = INTERNAL_KIND_META.fn;
  const tableMeta = INTERNAL_KIND_META.table;
  const typeMeta = INTERNAL_KIND_META.type;
  const portMeta = INTERNAL_KIND_META.port;

  let fallbackCol = 0;
  let fallbackRow = 0;
  for (const fnSpec of blueprint.functions) {
    const placement = FEISHU_FN_PLACEMENTS[fnSpec.name];
    let subZoneId = 'sub-feishu-egress';
    let xPos = 2596 + fallbackCol * 420;
    let yPos = 114 + fallbackRow * 212;
    let shortTitle = fnSpec.name;
    let ioHint = fnSpec.signature;

    if (placement !== undefined) {
      subZoneId = placement.subZoneId;
      const originX = FEISHU_SUBZONE_X_ORIGIN[placement.subZoneId] ?? 40;
      xPos = originX + 36 + placement.col * 420;
      yPos = 114 + placement.row * 212;
      shortTitle = placement.shortTitle;
      ioHint = placement.ioHint;
    }
    if (placement === undefined) {
      fallbackCol += 1;
      if (fallbackCol >= 3) {
        fallbackCol = 0;
        fallbackRow += 1;
      }
    }

    nodes.push({
      id: `feishu:fn:${fnSpec.name}`,
      zoneId: 'feishu',
      subZoneId,
      kind: 'fn',
      badgeLabel: INTERNAL_KIND_BADGE.fn,
      title: shortTitle,
      symbolName: fnSpec.name,
      filePath: fnSpec.filePath,
      summary: fnSpec.purpose,
      signatureOrHint: fnSpec.signature,
      ioHint,
      color: fnMeta.color,
      softBg: fnMeta.softBg,
      position: { x: xPos, y: yPos },
      linkedOverviewNodeId: fnSpec.linkedNodeId,
      fnSpec,
    });
  }

  for (let idx = 0; idx < blueprint.tables.length; idx += 1) {
    const tblSpec = blueprint.tables[idx]!;
    const colSummary = tblSpec.columns
      .slice(0, 2)
      .map((c) => c.name)
      .join(' · ');
    nodes.push({
      id: `feishu:table:${tblSpec.name}`,
      zoneId: 'feishu',
      subZoneId: 'sub-feishu-state',
      kind: 'table',
      badgeLabel: INTERNAL_KIND_BADGE.table,
      title: tblSpec.name,
      symbolName: `${tblSpec.kind.toUpperCase()} · ${tblSpec.name}`,
      filePath: tblSpec.location,
      summary: tblSpec.purpose,
      signatureOrHint: tblSpec.location,
      ioHint: colSummary,
      color: tableMeta.color,
      softBg: tableMeta.softBg,
      position: { x: 76 + idx * 400, y: 902 },
      tableSpec: tblSpec,
    });
  }

  for (let idx = 0; idx < blueprint.types.length; idx += 1) {
    const tpSpec = blueprint.types[idx]!;
    const col = idx % 6;
    const row = Math.floor(idx / 6);
    nodes.push({
      id: `feishu:type:${tpSpec.name}`,
      zoneId: 'feishu',
      subZoneId: 'sub-feishu-state',
      kind: 'type',
      badgeLabel: INTERNAL_KIND_BADGE.type,
      title: tpSpec.name,
      symbolName: `${tpSpec.kind} ${tpSpec.name}`,
      filePath: tpSpec.filePath,
      summary: tpSpec.purpose,
      signatureOrHint: tpSpec.keyFields.join(', '),
      ioHint: tpSpec.keyFields.slice(0, 3).join(' · '),
      color: typeMeta.color,
      softBg: typeMeta.softBg,
      position: { x: 76 + col * 400, y: 1134 + row * 204 },
      typeSpec: tpSpec,
    });
  }

  const incomingPorts: InternalGraphNode[] = [];
  const outgoingPorts: InternalGraphNode[] = [];
  const seenPortIds = new Set<string>();

  for (const conn of input.incoming) {
    const peerZone = conn.peerZone;
    const peerId = peerZone?.id ?? conn.sourceZoneId;
    const portId = `feishu:port:in:${peerId}:${conn.edgeId}`;
    if (seenPortIds.has(portId)) {
      continue;
    }
    seenPortIds.add(portId);
    const yPos = 906 + incomingPorts.length * 168;
    incomingPorts.push({
      id: portId,
      zoneId: 'feishu',
      subZoneId: 'sub-feishu-ports',
      kind: 'port',
      badgeLabel: 'IN ←',
      title: `来自 ${peerZone?.title ?? peerId}`,
      symbolName: conn.label,
      filePath: `${peerZone?.dirPath ?? ''} → feishu`,
      summary: `${conn.sourceNodeTitle} → ${conn.targetNodeTitle}`,
      signatureOrHint: conn.condition,
      ioHint: `点击钻入 ${peerZone?.dirPath ?? peerId}`,
      color: portMeta.color,
      softBg: portMeta.softBg,
      position: { x: 2620, y: yPos },
      peerZoneId: peerId,
      peerEdgeId: conn.edgeId,
      linkedOverviewNodeId: conn.targetNodeId,
      portDirection: 'in',
      portCondition: conn.condition,
      portPayload: conn.payloadDesc,
    });
  }

  //M 确保存在 collab 回信入站稳定主端口，与 fi-e20 精确对接。
  const primaryInPortId = 'feishu:port:in:collab';
  if (!incomingPorts.some((p) => p.peerZoneId === 'collab')) {
    incomingPorts.push({
      id: primaryInPortId,
      zoneId: 'feishu',
      subZoneId: 'sub-feishu-ports',
      kind: 'port',
      badgeLabel: 'IN ←',
      title: '来自 collab / agent-core',
      symbolName: 'channel/send 回发入口',
      filePath: 'src/plugins/collab/ & agent-core/ → feishu',
      summary: '接收多体转发与机器人会话生成的最终答复文本触发异步分段回传',
      signatureOrHint: "ctx.on('channel/send') when channel === 'feishu'",
      ioHint: '点击钻入 collab 内部画布',
      color: portMeta.color,
      softBg: portMeta.softBg,
      position: { x: 2620, y: 906 + incomingPorts.length * 168 },
      peerZoneId: 'collab',
      linkedOverviewNodeId: 'msg-event-send',
      portDirection: 'in',
      portCondition: '任何下游发出 channel/send 且 payload.channel === feishu',
      portPayload: 'FeishuChannelSendPayload(appId, chatId, sessionId, replyToMessageId, text)',
    });
  }
  if (incomingPorts.length > 0 && incomingPorts[0]?.id !== primaryInPortId) {
    //M 将首个 IN 端口复用为规范 ID，让 fi-e20 始终精准挂靠首个 collab 入站端口。
    const firstIn = incomingPorts[0]!;
    incomingPorts[0] = {
      ...firstIn,
      id: primaryInPortId,
    };
  }

  //M 增加 core 配置/安全网关入站支撑端口，完整体现公共核心区对飞书的约束。
  incomingPorts.push({
    id: 'feishu:port:in:core',
    zoneId: 'feishu',
    subZoneId: 'sub-feishu-ports',
    kind: 'port',
    badgeLabel: 'IN ←',
    title: '来自 公共核心区 (安全与配置)',
    symbolName: 'utils/Security & Resources',
    filePath: 'src/utils/ & src/Server.ts → feishu',
    summary: '提供管理员接口鉴权校验、32MB 媒体上限、目录穿越防护与配置热重载事件',
    signatureOrHint: 'security.requireBossAdmin / config/reloaded',
    ioHint: '点击钻入 core 内部画布',
    color: portMeta.color,
    softBg: portMeta.softBg,
    position: { x: 2620, y: 906 + incomingPorts.length * 168 },
    peerZoneId: 'core',
    linkedOverviewNodeId: 'boot-config',
    portDirection: 'in',
    portCondition: 'Fastify HTTP 路由鉴权、文件读取校验及配置热加载时必然触发',
    portPayload: 'AuthContext + JimuConfig.channels.feishu + MAX_REMOTE_MEDIA_BYTES',
  });

  for (const conn of input.outgoing) {
    const peerZone = conn.peerZone;
    const peerId = peerZone?.id ?? conn.targetZoneId;
    const portId = `feishu:port:out:${peerId}`;
    if (seenPortIds.has(portId)) {
      continue;
    }
    seenPortIds.add(portId);
    const yPos = 906 + outgoingPorts.length * 168;
    outgoingPorts.push({
      id: portId,
      zoneId: 'feishu',
      subZoneId: 'sub-feishu-ports',
      kind: 'port',
      badgeLabel: 'OUT →',
      title: `流向 ${peerZone?.title ?? peerId}`,
      symbolName: conn.label,
      filePath: `feishu → ${peerZone?.dirPath ?? peerId}`,
      summary: `${conn.sourceNodeTitle} → ${conn.targetNodeTitle}`,
      signatureOrHint: conn.condition,
      ioHint: `点击钻入 ${peerZone?.dirPath ?? peerId}`,
      color: portMeta.color,
      softBg: portMeta.softBg,
      position: { x: 3360, y: yPos },
      peerZoneId: peerId,
      peerEdgeId: conn.edgeId,
      linkedOverviewNodeId: conn.sourceNodeId,
      portDirection: 'out',
      portCondition: conn.condition,
      portPayload: conn.payloadDesc,
    });
  }

  if (!outgoingPorts.some((p) => p.id === 'feishu:port:out:collab')) {
    outgoingPorts.unshift({
      id: 'feishu:port:out:collab',
      zoneId: 'feishu',
      subZoneId: 'sub-feishu-ports',
      kind: 'port',
      badgeLabel: 'OUT →',
      title: '流向 collab 多体协作转发',
      symbolName: 'channel/after-receive',
      filePath: 'feishu → src/plugins/collab/Relay.ts',
      summary: '同步触发协同判别器识别前线直通或外部 AI 转发，必要时拦截默认直投',
      signatureOrHint: "ctx.serial('channel/after-receive', FeishuAfterReceiveEvent)",
      ioHint: '点击钻入 collab 内部画布',
      color: portMeta.color,
      softBg: portMeta.softBg,
      position: { x: 3360, y: 906 },
      peerZoneId: 'collab',
      linkedOverviewNodeId: 'msg-event-inbound',
      portDirection: 'out',
      portCondition: '每条有效飞书入站消息经排队锁进入路由决策阶段',
      portPayload: 'FeishuAfterReceiveEvent',
    });
  }

  for (const pNode of incomingPorts) {
    nodes.push(pNode);
  }
  for (const pNode of outgoingPorts) {
    nodes.push(pNode);
  }

  const nodeSet = new Set(nodes.map((n) => n.id));
  const edges: InternalGraphEdge[] = [];
  for (const rawEdge of FEISHU_CURATED_EDGES) {
    if (!nodeSet.has(rawEdge.source) || !nodeSet.has(rawEdge.target)) {
      continue;
    }
    let edgeColor = '#14b8a6';
    if (rawEdge.isCrossPort === true) {
      edgeColor = '#a855f7';
    }
    if (rawEdge.isDataAccess === true) {
      edgeColor = '#3b82f6';
    }
    edges.push({
      ...rawEdge,
      color: edgeColor,
    });
  }

  return {
    zoneId: 'feishu',
    subZones,
    nodes,
    edges,
    stats: {
      functionCount: blueprint.functions.length,
      tableCount: blueprint.tables.length,
      typeCount: blueprint.types.length,
      portCount: incomingPorts.length + outgoingPorts.length,
    },
  };
}

/**
 * 确定性多泳道自动布局引擎：将任意插件蓝图的全部函数、存储表、TS 类型与跨区端口
 * 编排为严格零重叠、带清晰绕卡走廊边与标签锚点的二级内部画布。
 * @param input 单对象入参（当前分区信息与入站/出站跨区连线摘要）。
 * @returns 完整插件内部画布拓扑。
 */
export function buildGenericPluginInternalGraphFromContext(
  input: BuildPluginInternalGraphContextInput,
): PluginInternalGraph {
  const { zoneSpec } = input;
  const zoneId = zoneSpec.id;
  const blueprint = zonesData.getZoneBlueprint(zoneId);

  const fnMeta = INTERNAL_KIND_META.fn;
  const tableMeta = INTERNAL_KIND_META.table;
  const typeMeta = INTERNAL_KIND_META.type;
  const portMeta = INTERNAL_KIND_META.port;

  let colCount = 3;
  if (blueprint.functions.length >= 10) {
    colCount = 4;
  }
  const colStep = 400;
  const rowStep = 208;
  const sub1X = 40;
  const sub1Y = 40;
  const fnRows = Math.max(1, Math.ceil(blueprint.functions.length / colCount));
  const sub1Width = colCount * colStep + 60;
  const sub1Height = fnRows * rowStep + 96;

  const nodes: InternalGraphNode[] = [];
  const fnIds: string[] = [];

  for (let idx = 0; idx < blueprint.functions.length; idx += 1) {
    const fnSpec = blueprint.functions[idx]!;
    const col = idx % colCount;
    const row = Math.floor(idx / colCount);
    const xPos = sub1X + 36 + col * colStep;
    const yPos = sub1Y + 74 + row * rowStep;
    const id = `${zoneId}:fn:${fnSpec.name}`;
    fnIds.push(id);
    nodes.push({
      id,
      zoneId,
      subZoneId: `sub-${zoneId}-fns`,
      kind: 'fn',
      badgeLabel: INTERNAL_KIND_BADGE.fn,
      title: fnSpec.name,
      symbolName: fnSpec.name,
      filePath: fnSpec.filePath,
      summary: fnSpec.purpose,
      signatureOrHint: fnSpec.signature,
      ioHint: toCompactPathLabel(fnSpec.filePath),
      color: zoneSpec.color,
      softBg: zoneSpec.softBg,
      position: { x: xPos, y: yPos },
      linkedOverviewNodeId: fnSpec.linkedNodeId,
      fnSpec,
    });
  }

  const sub2Y = sub1Y + sub1Height + 76;
  const tableRows = Math.max(1, Math.ceil(blueprint.tables.length / colCount));
  const typeRows = Math.max(1, Math.ceil(blueprint.types.length / colCount));
  const sub2Height = 90 + tableRows * 220 + typeRows * 196;

  const tableIds: string[] = [];
  for (let idx = 0; idx < blueprint.tables.length; idx += 1) {
    const tbl = blueprint.tables[idx]!;
    const col = idx % colCount;
    const row = Math.floor(idx / colCount);
    const id = `${zoneId}:table:${tbl.name}`;
    tableIds.push(id);
    nodes.push({
      id,
      zoneId,
      subZoneId: `sub-${zoneId}-state`,
      kind: 'table',
      badgeLabel: INTERNAL_KIND_BADGE.table,
      title: tbl.name,
      symbolName: `${tbl.kind.toUpperCase()} · ${tbl.name}`,
      filePath: tbl.location,
      summary: tbl.purpose,
      signatureOrHint: tbl.location,
      ioHint: tbl.columns
        .slice(0, 2)
        .map((c) => c.name)
        .join(' · '),
      color: tableMeta.color,
      softBg: tableMeta.softBg,
      position: { x: sub1X + 36 + col * colStep, y: sub2Y + 72 + row * 220 },
      tableSpec: tbl,
    });
  }

  const typeStartY = sub2Y + 72 + tableRows * 220;
  for (let idx = 0; idx < blueprint.types.length; idx += 1) {
    const tp = blueprint.types[idx]!;
    const col = idx % colCount;
    const row = Math.floor(idx / colCount);
    nodes.push({
      id: `${zoneId}:type:${tp.name}`,
      zoneId,
      subZoneId: `sub-${zoneId}-state`,
      kind: 'type',
      badgeLabel: INTERNAL_KIND_BADGE.type,
      title: tp.name,
      symbolName: `${tp.kind} ${tp.name}`,
      filePath: tp.filePath,
      summary: tp.purpose,
      signatureOrHint: tp.keyFields.join(', '),
      ioHint: tp.keyFields.slice(0, 3).join(' · '),
      color: typeMeta.color,
      softBg: typeMeta.softBg,
      position: { x: sub1X + 36 + col * colStep, y: typeStartY + row * 196 },
      typeSpec: tp,
    });
  }

  const portsX = sub1X + sub1Width + 140;
  const seenPortKeys = new Set<string>();
  const portItems: InternalGraphNode[] = [];

  for (const conn of input.incoming) {
    const peerZone = conn.peerZone;
    const peerId = peerZone?.id ?? conn.sourceZoneId;
    const portKey = `in:${peerId}:${conn.edgeId}`;
    if (seenPortKeys.has(portKey)) {
      continue;
    }
    seenPortKeys.add(portKey);
    portItems.push({
      id: `${zoneId}:port:${portKey}`,
      zoneId,
      subZoneId: `sub-${zoneId}-ports`,
      kind: 'port',
      badgeLabel: 'IN ←',
      title: `来自 ${peerZone?.title ?? peerId}`,
      symbolName: conn.label,
      filePath: `${peerZone?.dirPath ?? peerId} → ${zoneSpec.dirPath}`,
      summary: `${conn.sourceNodeTitle} → ${conn.targetNodeTitle}`,
      signatureOrHint: conn.condition,
      ioHint: `点击钻入 ${peerZone?.dirPath ?? peerId}`,
      color: portMeta.color,
      softBg: portMeta.softBg,
      position: { x: portsX + 36, y: sub1Y + 74 + portItems.length * 196 },
      peerZoneId: peerId,
      peerEdgeId: conn.edgeId,
      linkedOverviewNodeId: conn.targetNodeId,
      portDirection: 'in',
      portCondition: conn.condition,
      portPayload: conn.payloadDesc,
    });
  }

  for (const conn of input.outgoing) {
    const peerZone = conn.peerZone;
    const peerId = peerZone?.id ?? conn.targetZoneId;
    const portKey = `out:${peerId}:${conn.edgeId}`;
    if (seenPortKeys.has(portKey)) {
      continue;
    }
    seenPortKeys.add(portKey);
    portItems.push({
      id: `${zoneId}:port:${portKey}`,
      zoneId,
      subZoneId: `sub-${zoneId}-ports`,
      kind: 'port',
      badgeLabel: 'OUT →',
      title: `流向 ${peerZone?.title ?? peerId}`,
      symbolName: conn.label,
      filePath: `${zoneSpec.dirPath} → ${peerZone?.dirPath ?? peerId}`,
      summary: `${conn.sourceNodeTitle} → ${conn.targetNodeTitle}`,
      signatureOrHint: conn.condition,
      ioHint: `点击钻入 ${peerZone?.dirPath ?? peerId}`,
      color: portMeta.color,
      softBg: portMeta.softBg,
      position: { x: portsX + 36, y: sub1Y + 74 + portItems.length * 196 },
      peerZoneId: peerId,
      peerEdgeId: conn.edgeId,
      linkedOverviewNodeId: conn.sourceNodeId,
      portDirection: 'out',
      portCondition: conn.condition,
      portPayload: conn.payloadDesc,
    });
  }

  for (const p of portItems) {
    nodes.push(p);
  }

  const sub3Height = Math.max(sub1Height, 140 + portItems.length * 196);
  const subZones: InternalSubZoneSpec[] = [
    {
      id: `sub-${zoneId}-fns`,
      title: `1. ${zoneSpec.title} · 源码函数与处理模块 (${String(blueprint.functions.length)})`,
      subtitle: `${zoneSpec.dirPath} (${blueprint.entryFiles.slice(0, 3).join(' · ')})`,
      color: fnMeta.color,
      softBg: 'rgba(20, 184, 166, 0.07)',
      bounds: { x: sub1X, y: sub1Y, width: sub1Width, height: sub1Height },
    },
    {
      id: `sub-${zoneId}-state`,
      title: `2. 数据表、缓存与 TS 类型 (${String(blueprint.tables.length)} 表 · ${String(blueprint.types.length)} 类型)`,
      subtitle: '持久化表结构 / 内存锁 / 接口契约',
      color: tableMeta.color,
      softBg: 'rgba(59, 130, 246, 0.07)',
      bounds: { x: sub1X, y: sub2Y, width: sub1Width, height: sub2Height },
    },
    {
      id: `sub-${zoneId}-ports`,
      title: `3. 跨插件连线端口 (${String(portItems.length)})`,
      subtitle: '点击可跳转对端插件内部画布',
      color: portMeta.color,
      softBg: 'rgba(168, 85, 247, 0.07)',
      bounds: { x: portsX, y: sub1Y, width: 328, height: sub3Height },
    },
  ];

  const edges: InternalGraphEdge[] = [];
  for (let idx = 0; idx < blueprint.functions.length - 1; idx += 1) {
    const col = idx % colCount;
    if (col === colCount - 1) {
      continue;
    }
    const currNode = nodes[idx]!;
    const nextNode = nodes[idx + 1]!;
    const midX = currNode.position.x + INTERNAL_CARD_RENDER_BOX.fn.width + 78;
    const midY = currNode.position.y + INTERNAL_CARD_RENDER_BOX.fn.height / 2;
    edges.push({
      id: `${zoneId}-seq-${String(idx)}`,
      source: currNode.id,
      target: nextNode.id,
      label: '协同衔接',
      condition: `${currNode.symbolName} 完成后移交 ${nextNode.symbolName}`,
      payloadDesc: nextNode.signatureOrHint,
      color: zoneSpec.color,
      labelPoint: { x: midX, y: midY },
    });
  }

  for (let pIdx = 0; pIdx < portItems.length; pIdx += 1) {
    const portNode = portItems[pIdx]!;
    let linkedFn = fnIds[0];
    if (portNode.linkedOverviewNodeId !== undefined) {
      const matched = blueprint.functions.find((fn) => fn.linkedNodeId === portNode.linkedOverviewNodeId);
      if (matched !== undefined) {
        linkedFn = `${zoneId}:fn:${matched.name}`;
      }
    }
    if (linkedFn === undefined) {
      continue;
    }
    const labelAnchorX = portsX - 70;
    const labelAnchorY = portNode.position.y + 66;
    let srcId = linkedFn;
    let tgtId = portNode.id;
    if (portNode.portDirection === 'in') {
      srcId = portNode.id;
      tgtId = linkedFn;
    }
    edges.push({
      id: `${zoneId}-port-edge-${String(pIdx)}`,
      source: srcId,
      target: tgtId,
      label: portNode.symbolName,
      condition: portNode.portCondition ?? portNode.summary,
      payloadDesc: portNode.portPayload ?? '跨插件事件载荷',
      color: portMeta.color,
      isCrossPort: true,
      sourceHandle: undefined,
      targetHandle: undefined,
      waypoints: [{ x: labelAnchorX, y: labelAnchorY }],
      labelPoint: { x: labelAnchorX, y: labelAnchorY },
    });
  }

  if (tableIds.length > 0 && fnIds.length > 0) {
    const firstFn = fnIds[0]!;
    const firstTable = tableIds[0]!;
    const aisleY = sub1Y + sub1Height + 38;
    edges.push({
      id: `${zoneId}-state-access-0`,
      source: firstFn,
      target: firstTable,
      label: '持久化读写',
      condition: `${zoneSpec.title} 模块读写核心持久化存储`,
      payloadDesc: blueprint.tables[0]!.location,
      color: tableMeta.color,
      isDataAccess: true,
      sourceHandle: 'bottom-out',
      targetHandle: 'top-in',
      waypoints: [{ x: sub1X + 166, y: aisleY }],
      labelPoint: { x: sub1X + 200, y: aisleY },
    });
  }

  return {
    zoneId,
    subZones,
    nodes,
    edges,
    stats: {
      functionCount: blueprint.functions.length,
      tableCount: blueprint.tables.length,
      typeCount: blueprint.types.length,
      portCount: portItems.length,
    },
  };
}

/**
 * 统一调度函数：按传入分区上下文路由至飞书精调调用链画布或通用多泳道画布。
 * @param input 分区基础信息与入站/出站跨插件连线摘要。
 * @returns 完整插件二级内部画布数据。
 */
export function buildPluginInternalGraphFromContext(input: BuildPluginInternalGraphContextInput): PluginInternalGraph {
  if (input.zoneSpec.id === 'feishu') return buildFeishuInternalGraphFromContext(input);

  return buildGenericPluginInternalGraphFromContext(input);
}

/** 将内部画布图投影为 React Flow 节点、子分区底框与边元素，并支持节点聚焦因果高亮与回放命中映射。 */
export interface BuildInternalReactFlowInput {
  readonly graph: PluginInternalGraph;                           /** 目标插件内部画布拓扑 */
  readonly categoryFilter?: InternalNodeKind | 'all';            /** 可选卡片类别过滤 */
  readonly selectedNodeId?: string;                              /** 当前选中内部卡片 ID */
  readonly selectedEdgeId?: string;                              /** 当前选中内部连线 ID */
  readonly searchQuery?: string;                                 /** 顶部搜索词 */
  readonly activeSnapshot?: types.ArchSnapshotRecord;            /** 可选真实运行回放快照 */
  readonly pendingReqCounts?: ReadonlyMap<string, number>;       /** 每个目标 ID 的待办需求数量 */
}

/**
 * 构建二级插件内部画布可直接传入 `<ReactFlow>` 的节点、子分区容器和连线数组。
 * @param input 单对象入参。
 * @returns 子分区底框节点、实体卡片节点、内部因果边与邻接高亮关系。
 */
export function buildInternalReactFlowElements(input: BuildInternalReactFlowInput): {
  readonly subZoneNodes: xyflow.Node<InternalSubZoneFlowData, 'internalSubzone'>[];
  readonly cardNodes: xyflow.Node<InternalCardFlowData, 'internalCard'>[];
  readonly edges: xyflow.Edge<InternalEdgeFlowData, 'internalEdge'>[];
  readonly upstreamIds: ReadonlySet<string>;
  readonly downstreamIds: ReadonlySet<string>;
} {
  const { graph } = input;
  const filterKind = input.categoryFilter ?? 'all';
  const cleanSearch = (input.searchQuery ?? '').trim().toLowerCase();

  const upstreamIds = new Set<string>();
  const downstreamIds = new Set<string>();
  const connectedEdgeIds = new Set<string>();

  if (input.selectedNodeId !== undefined) {
    for (const e of graph.edges) {
      if (e.target === input.selectedNodeId) {
        upstreamIds.add(e.source);
        connectedEdgeIds.add(e.id);
      }
      if (e.source === input.selectedNodeId) {
        downstreamIds.add(e.target);
        connectedEdgeIds.add(e.id);
      }
    }
  }

  let selectedEdge: InternalGraphEdge | undefined;
  if (input.selectedEdgeId !== undefined) {
    selectedEdge = graph.edges.find((e) => e.id === input.selectedEdgeId);
  }

  let liveHitOverviewSet = new Set<string>();
  if (input.activeSnapshot !== undefined) {
    liveHitOverviewSet = new Set(input.activeSnapshot.hitNodeIds);
  }

  const subZoneCountMap = new Map<string, number>();
  for (const card of graph.nodes) {
    subZoneCountMap.set(card.subZoneId, (subZoneCountMap.get(card.subZoneId) ?? 0) + 1);
  }

  const subZoneNodes: xyflow.Node<InternalSubZoneFlowData, 'internalSubzone'>[] = graph.subZones.map((sz) => ({
    id: sz.id,
    type: 'internalSubzone',
    position: { x: sz.bounds.x, y: sz.bounds.y },
    style: { width: sz.bounds.width, height: sz.bounds.height, pointerEvents: 'none' },
    zIndex: -10,
    draggable: false,
    selectable: false,
    focusable: false,
    data: {
      subZone: sz,
      memberCount: subZoneCountMap.get(sz.id) ?? 0,
    },
  }));

  const cardNodes: xyflow.Node<InternalCardFlowData, 'internalCard'>[] = graph.nodes.map((card) => {
    const isSelected = input.selectedNodeId === card.id;
    let isSearchMatch = false;
    if (cleanSearch.length > 0) {
      const hay = `${card.title} ${card.symbolName} ${card.filePath} ${card.summary} ${card.signatureOrHint}`
        .toLowerCase();
      isSearchMatch = hay.includes(cleanSearch);
    }

    let isLiveHit = false;
    let liveBadgeText = '';
    if (
      card.linkedOverviewNodeId !== undefined
      && input.activeSnapshot !== undefined
      && liveHitOverviewSet.has(card.linkedOverviewNodeId)
    ) {
      isLiveHit = true;
      liveBadgeText = '回放命中';
      const ovVal = input.activeSnapshot.nodeValues[card.linkedOverviewNodeId];
      if (ovVal?.durationMs !== undefined && ovVal.durationMs > 0) {
        liveBadgeText = `命中 ${String(ovVal.durationMs)}ms`;
      }
    }

    let dimmed = false;
    let opacity = 1;
    if (filterKind !== 'all' && card.kind !== filterKind) {
      dimmed = true;
      opacity = 0.16;
    }
    if (
      input.selectedNodeId !== undefined
      && !isSelected
      && !upstreamIds.has(card.id)
      && !downstreamIds.has(card.id)
    ) {
      dimmed = true;
      opacity = 0.22;
    }
    if (
      input.selectedNodeId === undefined
      && selectedEdge !== undefined
      && card.id !== selectedEdge.source
      && card.id !== selectedEdge.target
    ) {
      dimmed = true;
      opacity = 0.24;
    }

    let relationRole: InternalCardFlowData['relationRole'] = 'none';
    if (isSelected) {
      relationRole = 'focus';
    }
    if (!isSelected && upstreamIds.has(card.id)) {
      relationRole = 'upstream';
    }
    if (!isSelected && downstreamIds.has(card.id)) {
      relationRole = 'downstream';
    }

    return {
      id: card.id,
      type: 'internalCard',
      position: { x: card.position.x, y: card.position.y },
      selected: isSelected,
      draggable: false,
      selectable: true,
      zIndex: 2,
      data: {
        card,
        dimmed,
        opacity,
        isSelected,
        isSearchMatch,
        isLiveHit,
        liveBadgeText,
        pendingReqCount: input.pendingReqCounts?.get(card.id) ?? 0,
        relationRole,
      },
    };
  });

  const edges: xyflow.Edge<InternalEdgeFlowData, 'internalEdge'>[] = graph.edges.map((edge) => {
    const isSelected = input.selectedEdgeId === edge.id;
    const isConnectedToFocused = connectedEdgeIds.has(edge.id);
    let dimmed = false;
    let opacity = 0.88;
    let animated = false;
    const highlighted = isSelected || isConnectedToFocused;

    if (input.selectedNodeId !== undefined && !isConnectedToFocused) {
      dimmed = true;
      opacity = 0.14;
    }
    if (input.selectedNodeId === undefined && selectedEdge !== undefined && !isSelected) {
      dimmed = true;
      opacity = 0.14;
    }
    if (highlighted) {
      opacity = 1;
      animated = true;
    }

    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
      type: 'internalEdge',
      animated,
      selected: isSelected,
      selectable: true,
      markerEnd: {
        type: 'arrow' as xyflow.MarkerType,
        color: edge.color,
        width: 15,
        height: 15,
        strokeWidth: 2,
      },
      data: {
        edge,
        strokeColor: edge.color,
        dimmed,
        opacity,
        highlighted,
        isSelected,
      },
    };
  });

  return { subZoneNodes, cardNodes, edges, upstreamIds, downstreamIds };
}

/**
 * 依据二级内部画布节点定义估算连线起终点连接桩坐标（供静态几何防碰撞单测校验）。
 * @param graph 目标插件内部画布模型。
 * @param edge 连线定义。
 * @returns 起终点近似坐标。
 */
export function getApproximateInternalEdgeEndpoints(
  graph: PluginInternalGraph,
  edge: InternalGraphEdge,
): {
  readonly sourceX: number;
  readonly sourceY: number;
  readonly targetX: number;
  readonly targetY: number;
} {
  const srcNode = graph.nodes.find((n) => n.id === edge.source);
  const tgtNode = graph.nodes.find((n) => n.id === edge.target);
  if (srcNode === undefined || tgtNode === undefined) {
    return { sourceX: 0, sourceY: 0, targetX: 0, targetY: 0 };
  }

  const srcBox = INTERNAL_CARD_RENDER_BOX[srcNode.kind];
  const tgtBox = INTERNAL_CARD_RENDER_BOX[tgtNode.kind];

  let sourceX = srcNode.position.x + srcBox.width;
  let sourceY = srcNode.position.y + srcBox.height / 2;
  if (edge.sourceHandle === 'bottom-out') {
    sourceX = srcNode.position.x + srcBox.width * 0.54;
    sourceY = srcNode.position.y + srcBox.height;
  }
  if (edge.sourceHandle === 'left-out') {
    sourceX = srcNode.position.x;
    sourceY = srcNode.position.y + srcBox.height / 2;
  }
  if (edge.sourceHandle === 'top-in') {
    sourceX = srcNode.position.x + srcBox.width / 2;
    sourceY = srcNode.position.y;
  }

  let targetX = tgtNode.position.x;
  let targetY = tgtNode.position.y + tgtBox.height / 2;
  if (edge.targetHandle === 'top-in') {
    targetX = tgtNode.position.x + tgtBox.width / 2;
    targetY = tgtNode.position.y;
  }
  if (edge.targetHandle === 'bottom-in') {
    targetX = tgtNode.position.x + tgtBox.width * 0.46;
    targetY = tgtNode.position.y + tgtBox.height;
  }
  if (edge.targetHandle === 'bottom-out') {
    targetX = tgtNode.position.x + tgtBox.width * 0.54;
    targetY = tgtNode.position.y + tgtBox.height;
  }
  if (edge.targetHandle === 'right-in') {
    targetX = tgtNode.position.x + tgtBox.width;
    targetY = tgtNode.position.y + tgtBox.height / 2;
  }

  return { sourceX, sourceY, targetX, targetY };
}

/** 计算内部画布一条连线的绕卡走廊 SVG 路径与防重叠标签锚点。 */
export function computeInternalEdgeGeometry(input: {
  readonly edge: InternalGraphEdge;    /** 内部连线规格 */
  readonly sourceX: number;              /** 起点 X */
  readonly sourceY: number;              /** 起点 Y */
  readonly targetX: number;              /** 终点 X */
  readonly targetY: number;              /** 终点 Y */
}): zonesData.CausalEdgeGeometry {
  const { edge, sourceX, sourceY, targetX, targetY } = input;
  const routePoints: { readonly x: number; readonly y: number }[] = [{ x: sourceX, y: sourceY }];
  if (edge.waypoints !== undefined && edge.waypoints.length > 0) {
    for (const wp of edge.waypoints) {
      routePoints.push(wp);
    }
  }
  if (
    (edge.waypoints === undefined || edge.waypoints.length === 0)
    && Math.abs(sourceX - targetX) > 2
    && Math.abs(sourceY - targetY) > 2
  ) {
    const midX = (sourceX + targetX) / 2;
    routePoints.push({ x: midX, y: sourceY }, { x: midX, y: targetY });
  }
  routePoints.push({ x: targetX, y: targetY });

  const path = zonesData.buildRoundedOrthogonalPath(routePoints, 12);
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;
  if (edge.labelPoint !== undefined) {
    labelX = edge.labelPoint.x;
    labelY = edge.labelPoint.y;
  }

  return { path, labelX, labelY };
}
