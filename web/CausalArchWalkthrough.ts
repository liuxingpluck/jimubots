/**
 * JimuBots 架构画布分步导览与变量变化追踪模块（v0.8.045）：
 * - 为全部 4 条端到端因果链路（启动与装配 / 消息收发流 / 定时巡检与自动派单 / 实时日志追踪）提供交互式分步导览脚本；
 * - 每步精确标注核心关键变量在本节点的前后变化（Before → After），并自动叠加真实运行快照中的已脱敏实测值；
 * - 汇总单节点全部相关变量（静态 ER 接口字段 + 运行时快照实测扩展字段），帮助使用者零门槛读懂每一步运转机制；
 * - 内置 4 步交互式界面新手引导与持久化状态管理（localStorage 键 `jb_arch_onboarding_seen_v1`）。
 */
import * as causalData from './CausalArchData.ts';
import type * as types from './Types.ts';

/** 架构画布新手引导完成状态存储键。 */
export const ARCH_ONBOARDING_STORAGE_KEY = 'jb_arch_onboarding_seen_v1';

/** 单步导览中单个关键变量的 Before → After 变化定义。 */
export interface WalkthroughVariableChange {
  readonly key: string;             /** 变量或属性路径名称 */
  readonly label: string;           /** 大白话中文含义 */
  readonly before: string;          /** 进入本步之前的初始或前态值 */
  readonly after: string;           /** 经过本步处理后的输出或变更后状态 */
  readonly liveFieldKey?: string;   /** 对应实时回放 nodeValues.fields 的键名（用于实测覆盖） */
  readonly impact: string;          /** 该变化对下一步或整体系统的因果影响 */
}

/** 经实时快照水合后的变量变化展示对象。 */
export interface HydratedVariableChange extends WalkthroughVariableChange {
  readonly resolvedAfter: string;    /** 优先展示实测脱敏值，无快照时展示静态设计值 */
  readonly isLiveMeasured: boolean;  /** 是否已叠加本次真实运行快照的实测值 */
}

/** 分步导览单步剧本结构。 */
export interface WalkthroughStepSpec {
  readonly stepNumber: number;                                 /** 当前步序（从 1 开始） */
  readonly totalSteps: number;                                 /** 所属链路导览总步数 */
  readonly chainId: causalData.CausalChainId;                  /** 所属因果链路 ID */
  readonly nodeId: string;                                     /** 对应 `CAUSAL_ARCH_NODES` 节点 ID */
  readonly zoneId: causalData.ArchZoneId;                      /** 所属插件分区 ID（供一键钻入） */
  readonly headline: string;                                   /** 大白话步骤主标题 */
  readonly plainExplain: string;                               /** 本步发生了什么以及为何必然触发下一步 */
  readonly variableChanges: readonly WalkthroughVariableChange[]; /** 本步核心发生变化的变量列表 */
}

/** 节点全部相关变量聚合条目（汇总 ER 结构定义 + 实时脱敏采样值）。 */
export interface RelatedNodeVariableItem {
  readonly name: string;            /** 变量或字段名称 */
  readonly type: string;            /** 类型或来源分类 */
  readonly desc: string;            /** 中文作用说明 */
  readonly liveValueText?: string;  /** 实时快照捕获到的已脱敏文本值 */
  readonly fromLiveOnly: boolean;   /** 是否仅来自实时运行态扩展采样的字段 */
}

/** 4 步交互式界面引导卡片定义。 */
export interface ArchOnboardingStep {
  readonly index: number;                                          /** 引导序号（0..3） */
  readonly badge: string;                                          /** 顶部小徽标 */
  readonly title: string;                                          /** 引导标题 */
  readonly description: string;                                    /** 通俗交互说明 */
  readonly highlightArea: 'topbar' | 'replay' | 'inspector' | 'drill'; /** 关联功能区域提示 */
}

/** 四大因果运转链路的完整分步导览脚本（boot 6 步、channel 7 步、patrol 6 步、trace 6 步）。 */
export const WALKTHROUGH_STEPS_BY_CHAIN: Readonly<Record<causalData.CausalChainId, readonly WalkthroughStepSpec[]>> = {
  boot: [
    {
      stepNumber: 1,
      totalSteps: 6,
      chainId: 'boot',
      nodeId: 'boot-cli-argv',
      zoneId: 'core',
      headline: '第 1 步：接收命令行启动参数',
      plainExplain:
        '程序刚被拉起时，入口会从操作系统截取原始命令行参数（如 serve、监听端口与数据目录标志），'
        + '这是整套启动流水线唯一的原始输入来源。',
      variableChanges: [
        {
          key: 'argv[0]',
          label: '执行子命令',
          before: 'undefined（尚未解析命令）',
          after: "'serve'（或 'db-migrate' / 'version'）",
          liveFieldKey: 'argv[0]',
          impact: '决定进程是要启动 HTTP 主服务、执行迁移还是仅输出版本后退出',
        },
        {
          key: '--host / --port',
          label: '原始监听地址参数',
          before: '未读取进程入参',
          after: '127.0.0.1 : 30186',
          liveFieldKey: '--port',
          impact: '作为原始待核验标志交给下一步参数校验器检查合法性',
        },
        {
          key: '--data',
          label: '运行数据目录标志',
          before: '未指定运行时路径',
          after: "'jimubotsData'",
          liveFieldKey: '--data',
          impact: '指定后续配置文件、SQLite 数据库与频道凭证的存放位置',
        },
      ],
    },
    {
      stepNumber: 2,
      totalSteps: 6,
      chainId: 'boot',
      nodeId: 'boot-parse-cli',
      zoneId: 'core',
      headline: '第 2 步：入口一次性校验与路径安全护栏',
      plainExplain:
        '所有原始参数都会在进入业务层前统一执行类型范围检查与目录穿越拦截，'
        + '确认安全且定位到真实配置文件后，才生成干净强类型的服务启动选项。',
      variableChanges: [
        {
          key: 'serveOptions.port',
          label: '已校验服务端口',
          before: 'raw string（可能越界或缺失）',
          after: '30186（已验证 0..65535 合法整数）',
          liveFieldKey: 'port',
          impact: '保证 Fastify 服务与健康检查接口拿到确定不报错的端口',
        },
        {
          key: 'serveOptions.dataDir',
          label: '安全锁定数据目录',
          before: '未解析的相对目录名',
          after: '已通过穿越与盘符拦截校验的安全绝对路径',
          liveFieldKey: 'dataDirName',
          impact: '隔离所有持久化读写边界，杜绝越界读写宿主系统文件',
        },
        {
          key: 'configLoaded',
          label: '主配置文件存在校验',
          before: 'false（尚未探测磁盘）',
          after: 'true（已读取 config.yaml）',
          liveFieldKey: 'configLoaded',
          impact: '准备就绪后立即触发主配置对象生成',
        },
      ],
    },
    {
      stepNumber: 3,
      totalSteps: 6,
      chainId: 'boot',
      nodeId: 'boot-runtime-config',
      zoneId: 'core',
      headline: '第 3 步：生成只读运行时配置与插件装配清单',
      plainExplain:
        '系统将校验后的命令行参数与 config.yaml 深度合并并补齐默认值，'
        + '一次性把模型供应商、机器人清单、工作区与待装插件列表整理成冻结装配对象。',
      variableChanges: [
        {
          key: 'config.server',
          label: 'HTTP 鉴权与监听配置',
          before: '待合并默认值',
          after: '127.0.0.1:30186（管理员/工作节点令牌已装载）',
          liveFieldKey: 'server',
          impact: '确定后续 HTTP 服务监听地址及远端访问安全鉴权基线',
        },
        {
          key: 'config.bots & providers',
          label: '机器人与大模型清单',
          before: '[]（空列表）',
          after: '已按 YAML 载入全量 Bot、默认模型与思考档位',
          liveFieldKey: 'bots',
          impact: '让会话引擎与模型路由器开机即可识别可用机器人',
        },
        {
          key: 'config.plugins',
          label: '待挂载内置插件清单',
          before: '[]（未编排依赖图）',
          after: '已规范化启停列表（db/auth/feishu/bots/trace 等）',
          liveFieldKey: 'plugins',
          impact: '为下一步按依赖顺序拓扑安装插件提供权威清单',
        },
      ],
    },
    {
      stepNumber: 4,
      totalSteps: 6,
      chainId: 'boot',
      nodeId: 'boot-load-plugins',
      zoneId: 'core',
      headline: '第 4 步：按依赖拓扑序总装内置插件',
      plainExplain:
        '主装配器对插件依赖声明做拓扑排序，严格保证 db、security-gate、auth 等底层底座先启动，'
        + '然后再逐个挂载 bots、feishu、collab、ctlist、trace 等上层功能插件。',
      variableChanges: [
        {
          key: 'mountedPlugins',
          label: '已成功挂载插件数',
          before: '0 个已安装',
          after: '全部拓扑就绪插件装配完成',
          liveFieldKey: 'loadedCount',
          impact: '确保任何插件在 inject 取服务时都不可能拿到空引用',
        },
        {
          key: 'failedCount',
          label: '启动失败插件计数',
          before: '未检测',
          after: '0（全部健康就绪）',
          liveFieldKey: 'failedCount',
          impact: '核心必选插件异常即快速停机报错，确保运行态可信',
        },
        {
          key: 'ctx.services',
          label: 'Cordis 服务容器状态',
          before: '仅含骨架核心 4 件套',
          after: 'db / bots / feishu / collab / ctlist / trace 全量注册',
          liveFieldKey: 'orderedPlugins',
          impact: '所有跨插件事件与方法调用通道全部贯通',
        },
      ],
    },
    {
      stepNumber: 5,
      totalSteps: 6,
      chainId: 'boot',
      nodeId: 'boot-event-ready',
      zoneId: 'core',
      headline: '第 5 步：广播系统就绪开工事件',
      plainExplain:
        '当全部插件挂载完毕后，内核正式广播 `ready` 生命周期事件并记录本次启动编号，'
        + '所有监听就绪信号的服务在这一步同时收到开工指令。',
      variableChanges: [
        {
          key: 'lifecycleState',
          label: '系统生命周期状态',
          before: "'booting'（初始化装配中）",
          after: "'ready'（全量插件已就绪）",
          liveFieldKey: 'eventName',
          impact: '通知 Web 服务、定时巡检器与渠道插件立刻进入工作态',
        },
        {
          key: 'bootId',
          label: '本次启动唯一追溯 ID',
          before: 'undefined',
          after: 'boot_<timestamp>_xxxx（自动入库 arch_boot_history）',
          liveFieldKey: 'bootId',
          impact: '在架构画布右上角留存一份可随时回放的启动变量快照',
        },
        {
          key: 'version',
          label: '对外生效运行版本号',
          before: '静态磁盘读取前',
          after: '与根 version.json 完全一致的运行版本号',
          liveFieldKey: 'version',
          impact: '同步注入 /api/health 与控制台左上角版本状态栏',
        },
      ],
    },
    {
      stepNumber: 6,
      totalSteps: 6,
      chainId: 'boot',
      nodeId: 'boot-http-bots',
      zoneId: 'core',
      headline: '第 6 步：开放网页端口、机器人注册表与渠道连接',
      plainExplain:
        '收到开工信号后，Fastify HTTP 服务器正式绑定端口接管请求，机器人引擎就绪，'
        + '已启用的飞书应用也并发拉起长连接，整套系统完成开机并进入在线服务状态。',
      variableChanges: [
        {
          key: 'httpServer.listening',
          label: 'HTTP 服务监听状态',
          before: 'false（尚未对外监听）',
          after: 'true（127.0.0.1:30186 正式接单）',
          liveFieldKey: 'listenAddr',
          impact: '主聊天台、工作台、知识库与架构画布接口立即可访问',
        },
        {
          key: 'botsRegistry.count',
          label: '已上线机器人数量',
          before: '0（未建索引）',
          after: '全量配置 Bot 注册就绪并关联各自模型链路',
          liveFieldKey: 'botCount',
          impact: '前端发消息或飞书来消息可毫秒级路由到指定 Bot',
        },
        {
          key: 'feishuChannels',
          label: '飞书长连接活跃数',
          before: '0 条长连接',
          after: '所有 enabled=true 应用 WSClient 在线收信',
          liveFieldKey: 'feishuChannels',
          impact: '外部群聊与私聊消息自此刻起自动实时流入 JimuBots',
        },
      ],
    },
  ],

  channel: [
    {
      stepNumber: 1,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-ingress',
      zoneId: 'feishu',
      headline: '第 1 步：外部渠道长连接或网页统一收口',
      plainExplain:
        '无论是飞书长连接推来的群/私聊事件，还是网页聊天页发出的 POST /api/message/async，'
        + '都会先做复合幂等去重、防自回环检查和会话号定位。',
      variableChanges: [
        {
          key: 'channel',
          label: '入站消息来源渠道',
          before: '外部原始事件 / HTTP 请求',
          after: "'feishu' 或 'http'",
          liveFieldKey: 'channel',
          impact: '标记原路回传渠道，确保回答不会发错平台',
        },
        {
          key: 'sessionId',
          label: '持久化对话会话主键',
          before: '未映射的 chatId / 临时请求',
          after: 'ses_feishu_* 或前端 ses_* 稳定 ID',
          liveFieldKey: 'sessionId',
          impact: '锁定该聊天上下游唯一的存储与串行队列锁',
        },
        {
          key: 'inputPreview',
          label: '提取后的纯净用户输入',
          before: '含 @占位 / JSON 包裹的原始载荷',
          after: '去重与清洗后的干净文本（含附件占位）',
          liveFieldKey: 'inputPreview',
          impact: '准备交给路由事件总线判断由谁处理',
        },
      ],
    },
    {
      stepNumber: 2,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-event-inbound',
      zoneId: 'feishu',
      headline: '第 2 步：广播单入口标准化入站事件',
      plainExplain:
        '校验通过的消息打包成统一事件载荷沿 `channel/after-receive` 同步广播，'
        + '带上是否管理员、归属机器人与媒体附件信息。',
      variableChanges: [
        {
          key: 'botId',
          label: '默认归属机器人 ID',
          before: '渠道应用配置映射前',
          after: '锁定目标前台机器人标识',
          liveFieldKey: 'botId',
          impact: '若不被协作插件接管，将直接投递给该机器人',
        },
        {
          key: 'handled',
          label: '下游接管拦截标志',
          before: 'false（尚未经过路由判断）',
          after: '等待协作判别器决定 false（直投）或 true（拦截）',
          liveFieldKey: 'handled',
          impact: '控制消息进入默认直答还是转发给后台协作流程',
        },
      ],
    },
    {
      stepNumber: 3,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-route-relay',
      zoneId: 'collab',
      headline: '第 3 步：协作转发与直通路由判别',
      plainExplain:
        '协同路由器检查消息是否带有特定助手前缀或独占机器人规则；命中则转交对应执行队列并标记接管，'
        + '否则放行回到默认前台机器人直答通道。',
      variableChanges: [
        {
          key: 'handledByRelay',
          label: '是否被协作转发接管',
          before: '待判别',
          after: 'false（直投前台 Bot）或 true（命中中继转发）',
          liveFieldKey: 'handledByRelay',
          impact: '避免同一条消息同时被前台 Bot 与中继重复回复',
        },
        {
          key: 'routedBot',
          label: '最终负责思考的机器人',
          before: '默认路由候选',
          after: '确定执行推理的机器人名称',
          liveFieldKey: 'routedBot',
          impact: '连同所属 workspace 一起装入本轮对话运行封套',
        },
      ],
    },
    {
      stepNumber: 4,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-envelope-state',
      zoneId: 'agent-core',
      headline: '第 4 步：装载对话上下文与持久化会话状态表',
      plainExplain:
        '智能体核心从数据库拉取该会话历史上下文，设定安全思考深度档位与工作区隔离边界，'
        + '并插入本轮用户消息准备调用大模型。',
      variableChanges: [
        {
          key: 'kind',
          label: '会话执行角色类型',
          before: '新建/未载入状态',
          after: "'front'（前台对话）或 'background'（后台任务）",
          liveFieldKey: 'kind',
          impact: '自动约束模型思考强度上限与工具授权范围',
        },
        {
          key: 'maxThinkingEffort',
          label: '最大推理思考深度',
          before: '未限定',
          after: '前台限 medium 防卡死，后台开放 high',
          liveFieldKey: 'maxThinkingEffort',
          impact: '保障对话秒回响应体验与复杂后台任务推理深度兼顾',
        },
        {
          key: 'transcript',
          label: '对话上下文消息条数',
          before: 'N 条历史轮次',
          after: 'N + 1 条（已追加本轮提问与附件描述）',
          liveFieldKey: 'transcript',
          impact: '作为完整 Prompt 上下文送入多轮工具循环',
        },
      ],
    },
    {
      stepNumber: 5,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-bots-model',
      zoneId: 'agent-core',
      headline: '第 5 步：多轮大模型推理与安全工具执行循环',
      plainExplain:
        '在同会话严格串行锁保护下，引擎循环经过模型前检查、供应商调用、工具执行前门禁与工具后回写，'
        + '直到模型输出最终答复或遇到策略拦截安全收敛。',
      variableChanges: [
        {
          key: 'model',
          label: '实际响应模型标识',
          before: '主/备选模型路由链',
          after: '命中且健康的实际大模型名称',
          liveFieldKey: 'model',
          impact: '发生限流或故障时自动按备选链无感降级',
        },
        {
          key: 'steps & toolCalls',
          label: '推理轮次与工具调用',
          before: 'steps=0, toolCalls=[]',
          after: '完成 N 轮思考与工具执行（全程受安全门禁约束）',
          liveFieldKey: 'toolCalls',
          impact: '产出经过真实文件/知识/视觉/工具验证的最终回复',
        },
        {
          key: 'durationMs',
          label: '本轮完整推理耗时',
          before: '0ms',
          after: '端到端真实执行耗时毫秒数',
          liveFieldKey: 'durationMs',
          impact: '实时写回轨迹归档，并在回放视图绿色显示',
        },
      ],
    },
    {
      stepNumber: 6,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-event-send',
      zoneId: 'feishu',
      headline: '第 6 步：广播回答完成回发渠道事件',
      plainExplain:
        '当大模型生成出完整答复文本，系统广播 `channel/send` 事件，'
        + '附带来源渠道、`appId` 与原消息 ID 准备异步投递。',
      variableChanges: [
        {
          key: 'channel',
          label: '投递回发目标渠道',
          before: 'Bots 内部纯文本答案',
          after: "'feishu' / 'http' 原路投递信号",
          liveFieldKey: 'channel',
          impact: '让各自渠道适配器决定是否认领并回写客户端',
        },
        {
          key: 'text',
          label: '待分段回发答复预览',
          before: '尚未外发',
          after: '经脱敏与清理后的答复正文摘要',
          liveFieldKey: 'text',
          impact: '触发最终渠道安全清洗与推送收尾动作',
        },
      ],
    },
    {
      stepNumber: 7,
      totalSteps: 7,
      chainId: 'channel',
      nodeId: 'msg-egress',
      zoneId: 'feishu',
      headline: '第 7 步：飞书防串号分段回发或网页收尾',
      plainExplain:
        '飞书适配器按 `appId` 锁定对应机器人发信，剔除敏感键值并按 4000 字节换行安全切分后发送、同时撤回 Typing 表情；'
        + '网页端则向前端推送 done 收尾帧。',
      variableChanges: [
        {
          key: 'replyLen',
          label: '最终成功回发总长度',
          before: '0 字节未发出',
          after: '已完成分段安全投递的答复长度',
          liveFieldKey: 'replyLen',
          impact: '单轮一问一答正式完成闭环送达',
        },
        {
          key: 'replyPreview',
          label: '已送达内容摘要',
          before: '生成中 / Typing 表情',
          after: '用户侧完整可读答复（Typing 已自动撤回）',
          liveFieldKey: 'replyPreview',
          impact: '会话状态收敛为 done 并持久化落盘供后续回放',
        },
      ],
    },
  ],

  patrol: [
    {
      stepNumber: 1,
      totalSteps: 6,
      chainId: 'patrol',
      nodeId: 'patrol-timer',
      zoneId: 'collab',
      headline: '第 1 步：定时巡检节拍器周期唤醒',
      plainExplain:
        '后台巡检定时器按预设间隔准时苏醒，在防重入串行队列保护下避免上一轮未结束时并发撞车。',
      variableChanges: [
        {
          key: 'triggerEvent',
          label: '本次唤醒触发信号',
          before: '定时器休眠等待中',
          after: '进入串行队列触发新一轮待办扫描',
          liveFieldKey: 'triggerEvent',
          impact: '驱动事件节点激活任务池排查',
        },
      ],
    },
    {
      stepNumber: 2,
      totalSteps: 6,
      chainId: 'patrol',
      nodeId: 'patrol-event-tick',
      zoneId: 'collab',
      headline: '第 2 步：派发巡检节拍触发事件',
      plainExplain:
        '将本轮巡检计划与时间戳封装为标准事件，通知任务清单模块以零 Token 成本先扫描到期任务。',
      variableChanges: [
        {
          key: 'eventName',
          label: '巡检事件名称',
          before: 'idle 空闲等待',
          after: 'swarm/patrol-dispatched 或 ctlist/decision-created',
          liveFieldKey: 'eventName',
          impact: '推动到零费用任务池过滤环节',
        },
      ],
    },
    {
      stepNumber: 3,
      totalSteps: 6,
      chainId: 'patrol',
      nodeId: 'patrol-scan-pool',
      zoneId: 'ctlist',
      headline: '第 3 步：零费用扫描到期可自动执行任务',
      plainExplain:
        '纯 SQL 与规则函数筛选出状态待办、已到计划时间且非「仅人工处理（humanOnly）」的候选任务，'
        + '严防 AI 越权修改人工独占事项。',
      variableChanges: [
        {
          key: 'matchedTaskId',
          label: '命中待派单任务 ID',
          before: '待扫描全池',
          after: '筛选出的首个合法可执行 taskId',
          liveFieldKey: 'matchedTaskId',
          impact: '若无到期任务本轮零消耗直接休眠；命中则进入防撞加锁',
        },
      ],
    },
    {
      stepNumber: 4,
      totalSteps: 6,
      chainId: 'patrol',
      nodeId: 'patrol-action-plan',
      zoneId: 'collab',
      headline: '第 4 步：构建自动派单计划与工作区防撞写锁',
      plainExplain:
        '为命中任务申请独立工作区写锁或并发占坑锁，派生后台专属子会话，确保多任务绝不互相覆盖代码。',
      variableChanges: [
        {
          key: 'lockMode',
          label: '工作区锁模式',
          before: 'unlocked 无锁',
          after: "'write'（排他防撞锁定）",
          liveFieldKey: 'lockMode',
          impact: '保障后台自动化改码与测试安全隔离运行',
        },
        {
          key: 'patrolSessionId',
          label: '独立后台派单会话 ID',
          before: 'undefined',
          after: 'ses_patrol_* 后台会话',
          liveFieldKey: 'patrolSessionId',
          impact: '正式交付执行器认领开跑或转人工决策',
        },
      ],
    },
    {
      stepNumber: 5,
      totalSteps: 6,
      chainId: 'patrol',
      nodeId: 'patrol-claim-decide',
      zoneId: 'ctlist',
      headline: '第 5 步：认领任务执行或生成人工拍板决策卡',
      plainExplain:
        '条件满足则由 AI 执行器认领并开跑；若涉及高危变更或方案分歧，则自动生成待审核决策卡并推送桌面通知。',
      variableChanges: [
        {
          key: 'outcome',
          label: '本轮认领 / 决策结果',
          before: 'todo 待办',
          after: 'dispatched（自动派单）或 decision_created（需人工拍板）',
          liveFieldKey: 'outcome',
          impact: '确定后续进入自动化完成回写还是等待人工确认后闭环',
        },
      ],
    },
    {
      stepNumber: 6,
      totalSteps: 6,
      chainId: 'patrol',
      nodeId: 'patrol-event-decision',
      zoneId: 'ctlist',
      headline: '第 6 步：人工拍板结论回流写回形成闭环',
      plainExplain:
        '一旦人工在工作台拍板同意或驳回，决定结果写回任务块并唤醒后续巡检，形成红色闭环自我推进。',
      variableChanges: [
        {
          key: 'itemId',
          label: '关联决策卡 / 任务 ID',
          before: 'waiting_decision 阻塞等待',
          after: 'approved / rejected（解锁下一周期巡检）',
          liveFieldKey: 'itemId',
          impact: '完成巡检闭环，下一节拍自动继续处理衍生后续项',
        },
      ],
    },
  ],

  trace: [
    {
      stepNumber: 1,
      totalSteps: 6,
      chainId: 'trace',
      nodeId: 'trace-exec-point',
      zoneId: 'trace-web',
      headline: '第 1 步：模型、工具与审批卡点运行状态采集',
      plainExplain:
        '每当主流程经过模型调用前后、工具执行前后或高危审批放行拦截时，采集点以只读方式暴露当前变更信号。',
      variableChanges: [
        {
          key: 'recordMode',
          label: '当前轨迹录制策略',
          before: '全局配置预设',
          after: "'on_demand'（仅 #debug 触发）或 'all'",
          liveFieldKey: 'recordMode',
          impact: '正常聊天零写盘开销，带上 #debug 自动录制完整变量过程',
        },
        {
          key: 'capturedEvents',
          label: '累计捕获事件点数',
          before: '0 条历史事件',
          after: '随运行推进递增的原子审计事件计数',
          liveFieldKey: 'capturedEvents',
          impact: '源源不断送到非阻塞旁听收集器',
        },
      ],
    },
    {
      stepNumber: 2,
      totalSteps: 6,
      chainId: 'trace',
      nodeId: 'trace-event-step',
      zoneId: 'trace-web',
      headline: '第 2 步：非阻塞旁听捕获每步变更字段',
      plainExplain:
        '收集器绝不阻塞对话主流程，哪怕日志表暂时繁忙也不会影响机器人正常回信，只负责高效提炼变更字段键清单。',
      variableChanges: [
        {
          key: 'eventName',
          label: '捕获生命周期钩子名',
          before: '运行中瞬态事件',
          after: 'session/before-model / after-tool 等规范事件名',
          liveFieldKey: 'eventName',
          impact: '帮助开发者精确知道变量在哪个环节被改写',
        },
        {
          key: 'seqRange',
          label: '单调递增事件序号区间',
          before: '无序内存回调',
          after: '全局连续单调递增 seq 序列号范围',
          liveFieldKey: 'seqRange',
          impact: '为断线重连增量补推与时间轴倒序回放提供严格序关系',
        },
      ],
    },
    {
      stepNumber: 3,
      totalSteps: 6,
      chainId: 'trace',
      nodeId: 'trace-span-duallog',
      zoneId: 'trace-web',
      headline: '第 3 步：去重归档快照并同步写入 Markdown 账本',
      plainExplain:
        '轨迹内容先递归脱敏全部密钥凭证，再按内容 SHA 哈希去重存入 `context_blobs`，极大节省重复提示词存储空间。',
      variableChanges: [
        {
          key: 'blobHash',
          label: '内容寻址去重快照块数',
          before: '重复冗余上下文文本',
          after: '按内容哈希唯一去重的脱敏快照块集合',
          liveFieldKey: 'blobHash',
          impact: '支持百步长任务全量复盘同时磁盘体积暴降 80%+',
        },
        {
          key: 'seq',
          label: '最新落盘审计序号',
          before: '上一帧序号',
          after: '提交事务并立即可被回放接口查询的最新 seq',
          liveFieldKey: 'seq',
          impact: '立刻驱动流引擎向在线浏览器推送实时帧',
        },
      ],
    },
    {
      stepNumber: 4,
      totalSteps: 6,
      chainId: 'trace',
      nodeId: 'trace-sse-bus',
      zoneId: 'trace-web',
      headline: '第 4 步：SSE 实时增量日志推流引擎',
      plainExplain:
        '服务端支持基于 `afterSeq` 游标的 Server-Sent Events 断线零丢帧续推，实时把新事件发给浏览器端。',
      variableChanges: [
        {
          key: 'activeClients',
          label: '当前在线 SSE 订阅数',
          before: '0 个连接',
          after: '已连接控制台页面流句柄数',
          liveFieldKey: 'activeClients',
          impact: '在线即享毫秒级流式文字和执行轨推进',
        },
        {
          key: 'totalFramesSent',
          label: '累计成功推送事件帧',
          before: '0 帧',
          after: '已发出且带序号校验的实时 SSE 帧总数',
          liveFieldKey: 'totalFramesSent',
          impact: '推动前端工作台自动更新步骤面板',
        },
      ],
    },
    {
      stepNumber: 5,
      totalSteps: 6,
      chainId: 'trace',
      nodeId: 'trace-workbench-ui',
      zoneId: 'trace-web',
      headline: '第 5 步：右侧工作台实时轨迹、快照对比与拍板',
      plainExplain:
        '浏览器端接收增量推流后，把长耗时步骤、工具参数、决策卡审批与架构画布实时变量快照统一展示在控制台右栏。',
      variableChanges: [
        {
          key: 'latestSeq',
          label: '前端本地对齐游标',
          before: '本地缓存 seq - 1',
          after: '与后端数据库严格一致的最新 seq',
          liveFieldKey: 'latestSeq',
          impact: '确保刷新、切换视角或断开重连绝不重渲染或漏帧',
        },
      ],
    },
    {
      stepNumber: 6,
      totalSteps: 6,
      chainId: 'trace',
      nodeId: 'trace-session-export',
      zoneId: 'trace-web',
      headline: '第 6 步：会话完整脱敏导出 Obsidian 笔记与 JSON',
      plainExplain:
        '任意已完成对话或调试会话可一键脱敏导出为标准 YAML Frontmatter Markdown 或结构化 JSON 档案，便于复盘归档。',
      variableChanges: [
        {
          key: 'exportPayload',
          label: '标准化脱敏导出包',
          before: '分散于 sessions + traces 的行数据',
          after: '含完整思考摘要、附件路径与安全脱敏头的 .md / .json',
          impact: '零密钥泄露地长期沉淀个人知识库或分享排障过程',
        },
      ],
    },
  ],
};

/** 4 步简洁界面引导文案列表。 */
export const ARCH_ONBOARDING_STEPS: readonly ArchOnboardingStep[] = [
  {
    index: 0,
    badge: '引导 1 / 4',
    title: '先选一条主线，或点「▶ 启动路径分步导览」',
    description:
      '系统运行分「启动与装配 / 消息收发 / 定时巡检 / 日志追踪」4 条主线。'
      + '推荐直接点左上角「▶ 启动路径分步导览」，跟着系统开机第 1 到第 6 步逐个看清楚每个关键变量怎么变化！',
    highlightArea: 'topbar',
  },
  {
    index: 1,
    badge: '引导 2 / 4',
    title: '右上角切换「真实运行回放」看真值',
    description:
      '切到某次真实启动、#debug 消息或巡检快照后，走过的节点卡片会亮起绿色「已命中」边框，'
      + '并把当前环境的真实变量值（端口、Bot 数量、耗时、模型等）直接灌入每张卡片！',
    highlightArea: 'replay',
  },
  {
    index: 2,
    badge: '引导 3 / 4',
    title: '点节点或分区，右侧浮窗看全变量并直接提需求',
    description:
      '点击画布上的任何节点、连线或插件分区标题，右侧浮窗会自动滑出，'
      + '支持点「放大」并排阅读全部关联变量、真实值与字段定义，底部还能直接写需求保存或派发任务。',
    highlightArea: 'inspector',
  },
  {
    index: 3,
    badge: '引导 4 / 4',
    title: '点「进入内部画布 ↗」查看插件全量函数与调用链',
    description:
      '每个插件分区都不止概览卡片：点「进入内部画布 ↗」或左上角「钻入飞书插件全函数图」，'
      + '就能在二级画布上铺开看 27 个飞书源码函数、6 张表、12 个 TS 类型和跨插件端口，随时一键返回全景。',
    highlightArea: 'drill',
  },
];

/**
 * 获取指定因果主线的分步导览步骤清单。
 * @param chainId 因果链路 ID。
 * @returns 该链路的有序导览步骤列表。
 */
export function getWalkthroughSteps(chainId: causalData.CausalChainId): readonly WalkthroughStepSpec[] {
  return WALKTHROUGH_STEPS_BY_CHAIN[chainId];
}

/**
 * 安全获取指定因果主线与下标对应的单步导览定义（自动钳制下标防止越界）。
 * @param input 单对象入参（链路 ID 与步骤索引）。
 * @returns 对应单步导览对象。
 */
export function getWalkthroughStep(input: {
  readonly chainId: causalData.CausalChainId;
  readonly stepIndex: number;
}): WalkthroughStepSpec {
  const steps = WALKTHROUGH_STEPS_BY_CHAIN[input.chainId];
  const clamped = Math.max(0, Math.min(input.stepIndex, steps.length - 1));
  return steps[clamped]!;
}

/**
 * 将单步导览的静态变量变化定义与当前真实运行快照（如已选中）执行水合融合，
 * 自动标记哪些字段已由本次真实运行采样实测覆盖。
 * @param input 单对象入参（当前步与可选运行快照）。
 * @returns 包含 resolvedAfter 与 isLiveMeasured 标记的变量变化列表。
 */
export function hydrateStepVariableChanges(input: {
  readonly step: WalkthroughStepSpec;
  readonly activeSnapshot?: types.ArchSnapshotRecord;
}): readonly HydratedVariableChange[] {
  let nodeLiveVal: types.ArchNodeLiveValue | undefined;
  if (
    input.activeSnapshot !== undefined
    && typeof input.activeSnapshot.nodeValues === 'object'
    && input.activeSnapshot.nodeValues !== null
  ) {
    nodeLiveVal = input.activeSnapshot.nodeValues[input.step.nodeId];
  }

  return input.step.variableChanges.map((item) => {
    if (
      item.liveFieldKey !== undefined
      && nodeLiveVal !== undefined
      && typeof nodeLiveVal.fields === 'object'
      && nodeLiveVal.fields !== null
      && Object.hasOwn(nodeLiveVal.fields, item.liveFieldKey)
    ) {
      const rawVal = nodeLiveVal.fields[item.liveFieldKey];
      if (rawVal !== undefined && rawVal !== null) {
        const previewText = formatCompactLiveDiffValue(rawVal);
        if (previewText.length > 0 && previewText !== '—') {
          return {
            ...item,
            resolvedAfter: previewText,
            isLiveMeasured: true,
          };
        }
      }
    }

    return {
      ...item,
      resolvedAfter: item.after,
      isLiveMeasured: false,
    };
  });
}

/**
 * 将未知类型的实测变量值压缩为适合 Before → After 对比卡片阅读的单行文本。
 * @param rawVal 已脱敏的实测字段值。
 * @returns 紧凑可读文本。
 */
function formatCompactLiveDiffValue(rawVal: unknown): string {
  if (typeof rawVal === 'string') {
    const compact = rawVal.replace(/\s+/gu, ' ').trim();
    if (compact.length <= 64) return compact;

    return `${compact.slice(0, 62)}…`;
  }
  return causalData.formatLiveFieldPreview(rawVal);
}

/**
 * 根据因果链路 ID 从后端聚合快照响应中挑选最新一条匹配回放记录（启动导览时自动叠加油墨真值）。
 * @param input 单对象入参（目标链路 ID 与后端快照响应）。
 * @returns 最新匹配快照记录；无数据时返回 undefined。
 */
export function findLatestSnapshotForChain(input: {
  readonly chainId: causalData.CausalChainId;
  readonly snapshotsData?: types.ArchSnapshotsResult;
}): types.ArchSnapshotRecord | undefined {
  if (input.snapshotsData === undefined) return undefined;

  const bucketMap: Readonly<Record<causalData.CausalChainId, readonly types.ArchSnapshotRecord[]>> = {
    boot: input.snapshotsData.boots,
    channel: input.snapshotsData.messages,
    patrol: input.snapshotsData.patrols,
    trace: input.snapshotsData.streams,
  };
  const candidates = bucketMap[input.chainId];
  if (candidates.length === 0) return undefined;

  let latest = candidates[0]!;
  for (const rec of candidates) {
    if (rec.timestamp > latest.timestamp) {
      latest = rec;
    }
  }
  return latest;
}

/**
 * 汇总某个画布节点的「全部相关变量」：合并静态 ER `structuredFields` 与本次快照 `liveValue.fields` 扩展字段。
 * @param input 单对象入参（架构节点与可选运行快照）。
 * @returns 去重合并后的全部相关变量清单。
 */
export function collectAllRelatedNodeVariables(input: {
  readonly node: causalData.CausalArchNode;
  readonly activeSnapshot?: types.ArchSnapshotRecord;
}): readonly RelatedNodeVariableItem[] {
  let liveFields: Readonly<Record<string, unknown>> | undefined;
  if (input.activeSnapshot !== undefined) {
    const nodeLive = input.activeSnapshot.nodeValues[input.node.id];
    if (nodeLive !== undefined && typeof nodeLive.fields === 'object' && nodeLive.fields !== null) {
      liveFields = nodeLive.fields;
    }
  }

  const results: RelatedNodeVariableItem[] = [];
  const coveredLiveKeys = new Set<string>();

  for (const fieldSpec of input.node.structuredFields) {
    let matchedVal: unknown;
    if (liveFields !== undefined) {
      if (Object.hasOwn(liveFields, fieldSpec.name)) {
        matchedVal = liveFields[fieldSpec.name];
        coveredLiveKeys.add(fieldSpec.name);
      }
      if (matchedVal === undefined) {
        const cleanKey = fieldSpec.name.replace(/[[\]{}()]/gu, '').split('/')[0]?.trim() ?? '';
        if (cleanKey.length > 0 && Object.hasOwn(liveFields, cleanKey)) {
          matchedVal = liveFields[cleanKey];
          coveredLiveKeys.add(cleanKey);
        }
      }
    }

    let liveValueText: string | undefined;
    if (matchedVal !== undefined) {
      liveValueText = formatCompactLiveDiffValue(matchedVal);
    }
    results.push({
      name: fieldSpec.name,
      type: fieldSpec.type,
      desc: fieldSpec.desc,
      liveValueText,
      fromLiveOnly: false,
    });
  }

  if (liveFields !== undefined) {
    for (const [liveKey, liveVal] of Object.entries(liveFields)) {
      if (coveredLiveKeys.has(liveKey) || liveKey === 'rawCount') {
        continue;
      }
      results.push({
        name: liveKey,
        type: '运行时采样扩展变量',
        desc: '由本次真实运行历史动态记录的扩展状态参数',
        liveValueText: formatCompactLiveDiffValue(liveVal),
        fromLiveOnly: true,
      });
    }
  }

  return results;
}

/**
 * 解析界面引导状态持久化存储句柄（自动兼容 Node 测试与 SSR 无 localStorage 场景）。
 * @param customStorage 可选注入存储桩。
 * @returns 存储接口或 undefined。
 */
function resolveOnboardingStorage(
  customStorage?: causalData.ArchRequirementStorageLike,
): causalData.ArchRequirementStorageLike | undefined {
  if (customStorage !== undefined) return customStorage;
  if (typeof window === 'undefined') return undefined;

  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * 查询当前浏览器是否已完成或跳过 4 步界面引导。
 * @param customStorage 可选自定义存储对象（供单测注入）。
 * @returns 已看过引导返回 true。
 */
export function hasSeenArchOnboarding(customStorage?: causalData.ArchRequirementStorageLike): boolean {
  const storage = resolveOnboardingStorage(customStorage);
  if (storage === undefined) return true;

  try {
    return storage.getItem(ARCH_ONBOARDING_STORAGE_KEY) === '1';
  } catch {
    return true;
  }
}

/**
 * 写入当前浏览器已完成（或重置）界面引导标记。
 * @param input 单对象入参（seen 开关与可选存储对象）。
 */
export function markArchOnboardingSeen(input?: {
  readonly seen?: boolean;
  readonly storage?: causalData.ArchRequirementStorageLike;
}): void {
  const storage = resolveOnboardingStorage(input?.storage);
  if (storage === undefined) return;

  try {
    if (input?.seen === false) {
      storage.setItem(ARCH_ONBOARDING_STORAGE_KEY, '0');
      return;
    }
    storage.setItem(ARCH_ONBOARDING_STORAGE_KEY, '1');
  } catch {
    return;
  }
}
