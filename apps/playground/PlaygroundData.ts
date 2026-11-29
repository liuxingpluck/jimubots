/**
 * JimuBots v0.8 双形态学习系统核心课程与场景数据（PlaygroundData.ts）：
 * - 形态 A（ARCH_SCENARIOS）：2 大互动架构点亮场景（12 插件 5 层 DAG 启动 + 飞书消息全链路 3 分支）；
 * - 形态 B（PLAYGROUND_LESSONS）：8 节从 0 到 1 真实可运行多文件实战课程（含参数表单、watch 观察与自测题）。
 */

/** 架构画布节点几何形状枚举：service=方块插件、event=菱形事件/关口、decision=三角形判断/安全闸门。 */
export type ArchNodeShape = 'service' | 'event' | 'decision';

/** 架构画布节点定义。 */
export interface ArchCanvasNode {
  readonly id: string;            /** 节点唯一标识 */
  readonly label: string;         /** 节点主标题 */
  readonly subtitle: string;      /** 节点职责副标题 */
  readonly shape: ArchNodeShape;  /** 几何形状 */
  readonly x: number;             /** SVG 中心 X 坐标 */
  readonly y: number;             /** SVG 中心 Y 坐标 */
  readonly layerTag: string;      /** 所属架构分层标签 */
}

/** 架构画布有向连线定义。 */
export interface ArchCanvasEdge {
  readonly id: string;            /** 连线唯一标识 */
  readonly from: string;          /** 起点节点 ID */
  readonly to: string;            /** 终点节点 ID */
  readonly label?: string;        /** 可选连线标注 */
  readonly variant?: 'normal' | 'danger' | 'warn'; /** 连线语义样式 */
}

/** 单步运行时变量快照（键名 -> 展示文本）。 */
export type ArchVariableSnapshot = Readonly<Record<string, string>>;

/** 单条运行时变量的源码归属与大白话说明元数据。 */
export interface ArchVariableMeta {
  readonly label: string;       /** 中文名称（让初学者一眼看懂） */
  readonly modulePath: string;  /** 真实所属源码文件/模块路径 */
  readonly symbolName: string;  /** 真实代码中的变量/字段/函数名 */
  readonly purpose: string;     /** 一句大白话说明该变量的用途 */
}

/** 架构画布单个演进步骤。 */
export interface ArchScenarioStep {
  readonly stepNumber: number;              /** 步骤序号（从 1 开始） */
  readonly title: string;                   /** 本步标题 */
  readonly roleLabel: string;               /** 当前激活节点或阶段角色标签 */
  readonly summary: string;                 /** 本步执行原理解说 */
  readonly commandPreview?: string;         /** 可选：本步对应的真实命令行或核心入口调用示例 */
  readonly activeNodeIds: readonly string[]; /** 本步点亮呼吸的节点 ID 列表 */
  readonly activeEdgeIds: readonly string[]; /** 本步高亮流动的连线 ID 列表 */
  readonly tone: 'normal' | 'success' | 'warn' | 'danger'; /** 本步状态色调 */
  readonly variables: ArchVariableSnapshot; /** 本步完整运行时变量快照 */
  readonly changedKeys: readonly string[];  /** 本步发生新增或变更的变量键名列表 */
}

/** 架构场景可选分支（例如审批放行 / 老板拒绝 / SEC-03 拦截）。 */
export interface ArchScenarioBranch {
  readonly id: string;                      /** 分支唯一标识 */
  readonly label: string;                   /** 分支切换按钮文案 */
  readonly badge: string;                   /** 分支语义短标签 */
  readonly tone: 'normal' | 'warn' | 'danger'; /** 分支胶囊配色 */
  readonly steps: readonly ArchScenarioStep[]; /** 该分支下的完整演进步骤 */
}

/** 形态 A 完整互动架构场景定义。 */
export interface ArchScenario {
  readonly id: string;                      /** 场景唯一标识 */
  readonly title: string;                   /** 场景名称 */
  readonly shortLabel: string;              /** 顶部切换 Tab 短标题 */
  readonly description: string;             /** 场景一句话说明 */
  readonly nodes: readonly ArchCanvasNode[]; /** 画布全部节点 */
  readonly edges: readonly ArchCanvasEdge[]; /** 画布全部连线 */
  readonly branches: readonly ArchScenarioBranch[]; /** 分支列表（单分支场景仅含 1 项） */
}

/** 形态 B 交互参数控件类型。 */
export type LessonParamType = 'text' | 'number' | 'select' | 'boolean';

/** 形态 B 单个交互参数定义。 */
export interface LessonParamSchema {
  readonly key: string;                     /** 注入到 params 对象中的字段名 */
  readonly label: string;                   /** 表单标签文案 */
  readonly type: LessonParamType;           /** 控件类型 */
  readonly defaultValue: string | number | boolean; /** 默认参数值 */
  readonly options?: readonly string[];     /** 当 type='select' 时的可选项列表 */
  readonly hint?: string;                   /** 可选参数提示 */
}

/** 形态 B 单个虚拟源码文件定义。 */
export interface LessonSourceFile {
  readonly name: string;                    /** 文件名（如 Bots.ts） */
  readonly role: string;                    /** 文件职责短说明 */
  readonly code: string;                    /** 初始可执行源码 */
}

/** 形态 B 掌握度自测选择题定义。 */
export interface LessonQuiz {
  readonly question: string;                /** 题干 */
  readonly options: readonly string[];      /** 4 个候选项 */
  readonly correctIndex: number;            /** 正确答案下标（0-based） */
  readonly explanation: string;             /** 答题后展示的原理解析 */
}

/** 形态 B 单节多文件实战课程定义。 */
export interface PlaygroundLesson {
  readonly id: string;                      /** 课程唯一 ID */
  readonly order: number;                   /** 课程序号（1..8） */
  readonly chapter: string;                 /** 所属章节分组 */
  readonly title: string;                   /** 课程主标题 */
  readonly subtitle: string;                /** 课程副标题 */
  readonly goal: string;                    /** 本节核心学习目标 */
  readonly keyPoints: readonly string[];    /** 核心原理拆解清单 */
  readonly challenge: string;               /** 动手修改参数或源码的实验目标 */
  readonly entryFile: string;               /** 沙箱入口文件名（通常为 run.ts） */
  readonly paramsSchema: readonly LessonParamSchema[]; /** 交互参数注入表单定义 */
  readonly files: readonly LessonSourceFile[]; /** 2~3 个可编辑关联源码文件 */
  readonly quiz: LessonQuiz;                /** 掌握度自测选择题 */
}

//==============================================================================
// 形态 A：2 大互动架构点亮场景数据 + 变量源码归属字典
//==============================================================================

/** 形态 A 全部运行时变量的真实源码模块、符号名与大白话用途字典。 */
export const ARCH_VARIABLE_META: Readonly<Record<string, ArchVariableMeta>> = {
  cliCommand: {
    label: '启动命令与子命令',
    modulePath: 'src/Main.ts',
    symbolName: 'runMain(process.argv.slice(2))',
    purpose: '程序最先收到的命令行指令（如 serve / version / db-migrate），决定以什么模式启动进程。',
  },
  cliServeInput: {
    label: '解析后的命令行参数',
    modulePath: 'src/utils/Checks.ts',
    symbolName: 'parseServeArgs(argv)',
    purpose: '把 --data、--port、--host 解析并校验合法；未传的项保持 undefined，自动回退读取 config.yaml。',
  },
  bootPhase: {
    label: '当前启动阶段',
    modulePath: 'src/Main.ts',
    symbolName: 'createApp() 生命周期阶段',
    purpose: '标识服务启动正走到哪一环（CLI 参数校验 → 装骨架 → DAG 排序 → 逐层挂插件 → 对外就绪）。',
  },
  skeletonLines: {
    label: '四件套纯代码行数',
    modulePath: 'src/Main|Resources|Sessions|Tools.ts',
    symbolName: 'Check_Skeleton.ts 行数红线',
    purpose: '监控极简核心骨架（去注释纯代码 ≤ 600 行），防止业务逻辑反向侵入核心层。',
  },
  dagLayer: {
    label: '当前挂载波次',
    modulePath: 'src/plugins/Index.ts',
    symbolName: 'sortPluginsByDependencies()',
    purpose: '由拓扑排序算出的 L0→L4 依赖波次，确保数据库与鉴权底座先起、业务与通道插件后上。',
  },
  loadedPlugins: {
    label: '已挂载插件状态表',
    modulePath: 'src/Resources.ts',
    symbolName: 'ctx.resources.pluginStatus',
    purpose: '逐个记录每个插件挂载成败（ok / failed），供 /api/health 与排障界面查询。',
  },
  schemaVersions: {
    label: 'SQLite 表结构版本',
    modulePath: 'src/plugins/db/Db.ts',
    symbolName: 'SQLite schema_version 表',
    purpose: '启动时核对数据库版本是否匹配当前代码，不一致立刻 Fail-Fast，防止脏数据写坏库。',
  },
  registeredTools: {
    label: '大模型工具注册箱',
    modulePath: 'src/Tools.ts',
    symbolName: 'ctx.tools（工具注册表）',
    purpose: '统一收纳各插件注册的原子工具（读文件/执行命令/任务抢标等），大模型全从这里发现和调用工具。',
  },
  httpRoutesCount: {
    label: '已挂载 HTTP 路由数',
    modulePath: 'src/Server.ts',
    symbolName: 'JimuHttpServer (Fastify 5)',
    purpose: '通过 http/register 事件收集的 REST API 与前端静态入口总数（含工作台、清单、学习画布）。',
  },
  feishuConnected: {
    label: '飞书长连接状态',
    modulePath: 'src/plugins/feishu/Feishu.ts',
    symbolName: 'WSClient.connected',
    purpose: '标识飞书多应用 WebSocket 是否连上云端，决定机器人能否实时收到并回复飞书消息。',
  },
  serviceReady: {
    label: '对外接客总绿灯',
    modulePath: 'src/Main.ts',
    symbolName: "ctx.emit('ready', argv)",
    purpose: 'HTTP 端口开始监听且所有插件挂载完成后的就绪标志，此时正式对外响应请求。',
  },
  channel: {
    label: '入站消息渠道',
    modulePath: 'src/plugins/feishu/Feishu.ts',
    symbolName: 'InboundMessage.channel',
    purpose: '区分消息来自飞书长连接还是 Web 控制台，便于按渠道格式化回复与隔离权限。',
  },
  botName: {
    label: '当前值班机器人',
    modulePath: 'src/plugins/programs/Programs.ts',
    symbolName: 'BotProfile.name',
    purpose: '标识这次由哪位机器人（如萧和大管家）承接会话，用来加载对应人设、模型和工作区。',
  },
  senderOpenId: {
    label: '发信人唯一标识',
    modulePath: 'src/plugins/feishu/Feishu.ts',
    symbolName: 'event.sender.sender_id.open_id',
    purpose: '飞书用户的稳定身份 ID，用来判定对方是不是老板本人还是外部访客。',
  },
  verifiedOwner: {
    label: '老板身份核验结果',
    modulePath: 'src/plugins/auth/Auth.ts',
    symbolName: 'isOwner / /pair 认主校验',
    purpose: '只有老板白名单命中才拥有高危操作审批权，防止外部人员冒充下达指令。',
  },
  thinkingEffort: {
    label: '前台思考深度封顶',
    modulePath: 'src/plugins/agent-core/Bots.ts',
    symbolName: 'before-model.thinkingEffort',
    purpose: '把前台对话思考档位封顶在 medium，避免简单问答过度思考拖慢响应和烧额度。',
  },
  contextMd5: {
    label: 'Prompt 前缀缓存指纹',
    modulePath: 'src/plugins/agent-core/ContextFit.ts',
    symbolName: 'prefixHash (MD5)',
    purpose: '对系统提示词与排序后的工具清单算指纹，命中上游 KV Cache 可大幅省钱提速。',
  },
  modelId: {
    label: '本次推理选用模型',
    modulePath: 'src/plugins/agent-core/ModelPi.ts',
    symbolName: 'ModelRequest.modelId',
    purpose: '记录实际路由到哪家供应商的哪个模型（支持按 Bot 配置与降级池切换）。',
  },
  toolIntent: {
    label: '大模型工具调用意图',
    modulePath: 'src/Sessions.ts',
    symbolName: 'ToolCallIntent (name + args)',
    purpose: '大模型请求执行的具体工具与参数，必须先过安全预审才能真正落地执行。',
  },
  approvalDecision: {
    label: 'SEC-01 审批裁决状态',
    modulePath: 'src/plugins/security-gate/SecurityGate.ts',
    symbolName: 'ApprovalRecord.decision',
    purpose: '记录写文件/执行命令等高危动作是等待老板确认、已批准、被拒绝还是被红线熔断。',
  },
  redactedSecrets: {
    label: 'SEC-02 敏感信息脱敏计数',
    modulePath: 'src/plugins/security-gate/SecurityGate.ts',
    symbolName: 'tool/after-call 脱敏卫士',
    purpose: '在工具结果返回给模型或写入日志前自动遮蔽 API Key / Token / 密码，防密钥外泄。',
  },
  replyChunks: {
    label: '飞书分段回传进度',
    modulePath: 'src/plugins/feishu/Transport.ts',
    symbolName: 'splitUtf8Chunks(≤4000B)',
    purpose: '按飞书单条消息字节上限自动有序切片发送，避免超长回复被接口拒收或截断。',
  },
};

/** 场景 1 节点：CLI 启动命令入口 + 四件套骨架 + 12 插件严格 5 层 DAG + 决策三角 + 事件菱形。 */
const BOOT_DAG_NODES: readonly ArchCanvasNode[] = [
  {
    id: 'cli-entry',
    label: 'CLI 启动命令',
    subtitle: 'bun run src/Main.ts serve',
    shape: 'service',
    x: 118,
    y: 56,
    layerTag: 'Step 1 · 命令行入口',
  },
  {
    id: 'skeleton',
    label: '四件套极简骨架',
    subtitle: 'Main / Resources / Sessions / Tools',
    shape: 'service',
    x: 356,
    y: 56,
    layerTag: 'Core ≤ 600L',
  },
  {
    id: 'dag-check',
    label: 'DAG 无环校验',
    subtitle: '拓扑排序 + 旧名别名归一',
    shape: 'decision',
    x: 604,
    y: 60,
    layerTag: 'Decision',
  },
  {
    id: 'event-bus',
    label: 'http/register & ready',
    subtitle: 'Cordis 事件总线广播',
    shape: 'event',
    x: 856,
    y: 60,
    layerTag: 'Event Bus',
  },
  {
    id: 'db',
    label: 'db',
    subtitle: 'Drizzle SQLite + schema_version',
    shape: 'service',
    x: 310,
    y: 162,
    layerTag: 'Layer 0',
  },
  {
    id: 'auth',
    label: 'auth',
    subtitle: 'RBAC / Token / 会话鉴权',
    shape: 'service',
    x: 670,
    y: 162,
    layerTag: 'Layer 0',
  },
  {
    id: 'security-gate',
    label: 'security-gate',
    subtitle: 'SEC-01~05 审批与外链卫士',
    shape: 'service',
    x: 310,
    y: 254,
    layerTag: 'Layer 1',
  },
  {
    id: 'programs',
    label: 'programs',
    subtitle: 'YAML 配置与 Bot 档案',
    shape: 'service',
    x: 670,
    y: 254,
    layerTag: 'Layer 1',
  },
  {
    id: 'runtime-tools',
    label: 'runtime-tools',
    subtitle: 'file-tools / exec / workspace',
    shape: 'service',
    x: 195,
    y: 346,
    layerTag: 'Layer 2',
  },
  {
    id: 'trace',
    label: 'trace',
    subtitle: '全链路轨迹与审计落库',
    shape: 'service',
    x: 490,
    y: 346,
    layerTag: 'Layer 2',
  },
  {
    id: 'memory',
    label: 'memory',
    subtitle: '长期记忆检索与压缩归档',
    shape: 'service',
    x: 785,
    y: 346,
    layerTag: 'Layer 2',
  },
  {
    id: 'ctlist',
    label: 'ctlist',
    subtitle: 'CTList 清单块 + 5 秒抢标',
    shape: 'service',
    x: 195,
    y: 438,
    layerTag: 'Layer 3',
  },
  {
    id: 'agent-core',
    label: 'agent-core',
    subtitle: 'bots → contextFit → modelPi',
    shape: 'service',
    x: 490,
    y: 438,
    layerTag: 'Layer 3',
  },
  {
    id: 'collab',
    label: 'collab',
    subtitle: '多 Bot 协作与共享任务池',
    shape: 'service',
    x: 785,
    y: 438,
    layerTag: 'Layer 3',
  },
  {
    id: 'feishu',
    label: 'feishu',
    subtitle: '飞书 WSClient + /pair 认主',
    shape: 'service',
    x: 310,
    y: 524,
    layerTag: 'Layer 4',
  },
  {
    id: 'web-api',
    label: 'web-api',
    subtitle: 'Fastify HTTP + 静态 SPA 托管',
    shape: 'service',
    x: 670,
    y: 524,
    layerTag: 'Layer 4',
  },
];

/** 场景 1 连线：清晰呈现 CLI 启动 → 骨架 → 5 层 DAG 严格单向依赖与事件广播。 */
const BOOT_DAG_EDGES: readonly ArchCanvasEdge[] = [
  { id: 'e-cli-sk', from: 'cli-entry', to: 'skeleton', label: 'runMain(argv)' },
  { id: 'e-sk-dag', from: 'skeleton', to: 'dag-check', label: '插件清单' },
  { id: 'e-dag-db', from: 'dag-check', to: 'db', label: 'L0' },
  { id: 'e-dag-auth', from: 'dag-check', to: 'auth', label: 'L0' },
  { id: 'e-db-sec', from: 'db', to: 'security-gate' },
  { id: 'e-auth-sec', from: 'auth', to: 'security-gate' },
  { id: 'e-db-prog', from: 'db', to: 'programs' },
  { id: 'e-auth-prog', from: 'auth', to: 'programs' },
  { id: 'e-sec-rt', from: 'security-gate', to: 'runtime-tools' },
  { id: 'e-sec-tr', from: 'security-gate', to: 'trace' },
  { id: 'e-prog-mem', from: 'programs', to: 'memory' },
  { id: 'e-rt-ct', from: 'runtime-tools', to: 'ctlist' },
  { id: 'e-tr-ac', from: 'trace', to: 'agent-core' },
  { id: 'e-mem-ac', from: 'memory', to: 'agent-core' },
  { id: 'e-mem-col', from: 'memory', to: 'collab' },
  { id: 'e-ac-fs', from: 'agent-core', to: 'feishu' },
  { id: 'e-ct-web', from: 'ctlist', to: 'web-api' },
  { id: 'e-ac-web', from: 'agent-core', to: 'web-api' },
  { id: 'e-col-web', from: 'collab', to: 'web-api' },
  { id: 'e-web-bus', from: 'web-api', to: 'event-bus', label: '挂载路由' },
];

/** 场景 1 的 9 步启动过程（从真实 CLI 启动命令出发，逐层点亮 12 插件）。 */
const BOOT_DAG_STEPS: readonly ArchScenarioStep[] = [
  {
    stepNumber: 1,
    title: '执行 CLI 启动命令，解析 --data / --port 参数',
    roleLabel: 'Step 1 · CLI 命令行入口 (src/Main.ts)',
    summary:
      '一切从命令行开始：开发态运行 bun run src/Main.ts serve（生产桌面壳由 jimubots.exe 静默拉起 runtime/jimubots-server.exe serve）。runMain() 先调用 checks.parseServeArgs() 解析参数并做合法性校验，随后把参数传入 createApp({ startHttp: true })。',
    commandPreview: 'bun run src/Main.ts serve --data ./jimubotsData --port 30186 --host 127.0.0.1',
    activeNodeIds: ['cli-entry'],
    activeEdgeIds: [],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'CLI_ARGS_PARSED',
      skeletonLines: '480/600',
      dagLayer: 'Entry',
      loadedPlugins: '[] (0/12)',
      schemaVersions: '{}',
      registeredTools: '[]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['cliCommand', 'cliServeInput', 'bootPhase'],
  },
  {
    stepNumber: 2,
    title: '初始化四件套极简骨架（createApp）',
    roleLabel: 'Core Skeleton (Cordis 4)',
    summary:
      'createApp() 实例化 Cordis 4 Context，并按固定顺序挂载三大骨架服务：Resources（读 config.yaml）→ Tools（空工具注册箱）→ Sessions（四关口对话状态机）。四件套纯代码严控 480/600 行，零反向依赖任何业务插件。',
    commandPreview: 'await createApp({ ...cliServeInput, startHttp: true, argv })',
    activeNodeIds: ['skeleton'],
    activeEdgeIds: ['e-cli-sk'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'SKELETON_INIT',
      skeletonLines: '480/600',
      dagLayer: 'Core',
      loadedPlugins: '[] (0/12)',
      schemaVersions: '{}',
      registeredTools: '[]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['bootPhase', 'skeletonLines', 'dagLayer'],
  },
  {
    stepNumber: 3,
    title: '12 插件 DAG 拓扑排序与无环校验',
    roleLabel: '△ 决策闸门：DAG 校验器',
    summary:
      '把旧配置别名（如 bitable→ctlist、bots→agent-core）幂等归一，执行 Kahn 拓扑排序检测循环依赖，生成严格 5 层启动序列。',
    activeNodeIds: ['dag-check'],
    activeEdgeIds: ['e-sk-dag'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'DAG_SORTED_OK',
      skeletonLines: '480/600',
      dagLayer: '0 → 1 → 2 → 3 → 4',
      loadedPlugins: 'planned: 12 plugins (0 cycles)',
      schemaVersions: '{}',
      registeredTools: '[]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['bootPhase', 'dagLayer', 'loadedPlugins'],
  },
  {
    stepNumber: 4,
    title: 'Layer 0：挂载 db 与 auth 底座',
    roleLabel: 'Layer 0 基础设施层',
    summary:
      'db 插件打开 Drizzle SQLite 连接并执行 #762 schema_version 守卫校验（不匹配立刻 Fail-Fast）；auth 插件就绪 RBAC 令牌与本机验权器。',
    activeNodeIds: ['db', 'auth'],
    activeEdgeIds: ['e-dag-db', 'e-dag-auth'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'MOUNT_LAYER_0',
      skeletonLines: '480/600',
      dagLayer: 'Layer 0 (2/12)',
      loadedPlugins: '[db, auth]',
      schemaVersions: '{ core: 8, ctlist: 4, trace: 3 }',
      registeredTools: '[]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['bootPhase', 'dagLayer', 'loadedPlugins', 'schemaVersions'],
  },
  {
    stepNumber: 5,
    title: 'Layer 1：加载 security-gate 与 programs',
    roleLabel: 'Layer 1 安全与配置层',
    summary:
      'security-gate 焊死 SEC-01~05 五大 P0 安全红线；programs 解析 config.yaml 并完成密钥脱敏与多 Bot 档案加载（如萧和大管家）。',
    activeNodeIds: ['security-gate', 'programs'],
    activeEdgeIds: ['e-db-sec', 'e-auth-sec', 'e-db-prog', 'e-auth-prog'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'MOUNT_LAYER_1',
      skeletonLines: '480/600',
      dagLayer: 'Layer 1 (4/12)',
      loadedPlugins: '[db, auth, security-gate, programs]',
      schemaVersions: '{ core: 8, ctlist: 4, trace: 3 }',
      registeredTools: '[]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['bootPhase', 'dagLayer', 'loadedPlugins'],
  },
  {
    stepNumber: 6,
    title: 'Layer 2：装载 runtime-tools、trace、memory',
    roleLabel: 'Layer 2 运行时能力层',
    summary:
      'runtime-tools 向骨架 Tools 注册箱注入 create_workspace / read_file / exec；trace 开启全链路审计；memory 接入长期记忆检索。',
    activeNodeIds: ['runtime-tools', 'trace', 'memory'],
    activeEdgeIds: ['e-sec-rt', 'e-sec-tr', 'e-prog-mem'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'MOUNT_LAYER_2',
      skeletonLines: '480/600',
      dagLayer: 'Layer 2 (7/12)',
      loadedPlugins: '[..., runtime-tools, trace, memory]',
      schemaVersions: '{ core: 8, ctlist: 4, trace: 3 }',
      registeredTools: '[create_workspace, read_file, write_file, exec]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['bootPhase', 'dagLayer', 'loadedPlugins', 'registeredTools'],
  },
  {
    stepNumber: 7,
    title: 'Layer 3：装配 ctlist、agent-core、collab',
    roleLabel: 'Layer 3 智能引擎与协作层',
    summary:
      'agent-core 在关口一 session/before-model 严格锁死 bots → contextFit → modelPi 注册顺序；ctlist 启用 5 秒抢标状态机；collab 接通多 Bot 协同。',
    activeNodeIds: ['ctlist', 'agent-core', 'collab'],
    activeEdgeIds: ['e-rt-ct', 'e-tr-ac', 'e-mem-ac', 'e-mem-col'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'MOUNT_LAYER_3',
      skeletonLines: '480/600',
      dagLayer: 'Layer 3 (10/12)',
      loadedPlugins: '[..., ctlist, agent-core, collab]',
      schemaVersions: '{ core: 8, ctlist: 4, trace: 3 }',
      registeredTools: '[create_workspace, read_file, write_file, exec, ctlist_bid]',
      httpRoutesCount: '0',
      feishuConnected: 'false',
      serviceReady: 'false',
    },
    changedKeys: ['bootPhase', 'dagLayer', 'loadedPlugins', 'registeredTools'],
  },
  {
    stepNumber: 8,
    title: 'Layer 4：启动 feishu 长连接与 web-api 网关',
    roleLabel: 'Layer 4 通道与 Web 接入层',
    summary:
      'feishu 建立 WSClient 长连接并就绪 /pair 认主指令；web-api 启动 Fastify 实例（127.0.0.1:30186）并托管主工作台、CTList 与 Playground SPA。',
    activeNodeIds: ['feishu', 'web-api'],
    activeEdgeIds: ['e-ac-fs', 'e-ct-web', 'e-ac-web', 'e-col-web'],
    tone: 'normal',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'MOUNT_LAYER_4',
      skeletonLines: '480/600',
      dagLayer: 'Layer 4 (12/12)',
      loadedPlugins: '12/12 ALL MOUNTED',
      schemaVersions: '{ core: 8, ctlist: 4, trace: 3 }',
      registeredTools: '[create_workspace, read_file, write_file, exec, ctlist_bid]',
      httpRoutesCount: '42',
      feishuConnected: 'true (WSClient online)',
      serviceReady: 'false',
    },
    changedKeys: [
      'bootPhase',
      'dagLayer',
      'loadedPlugins',
      'httpRoutesCount',
      'feishuConnected',
    ],
  },
  {
    stepNumber: 9,
    title: '广播 http/register 与 ready，系统全绿上线',
    roleLabel: '◇ Cordis 事件总线：ready',
    summary:
      'web-api 触发 http/register 收集全部插件子路由，随后 Cordis 广播 ready 事件。控制台输出 listening on http://127.0.0.1:30186/api/health，正式开始响应飞书与 Web 请求！',
    commandPreview: '[jimubots] listening on http://127.0.0.1:30186/api/health (data=jimubotsData)',
    activeNodeIds: ['event-bus'],
    activeEdgeIds: ['e-web-bus'],
    tone: 'success',
    variables: {
      cliCommand: 'serve (runMain 收到 argv)',
      cliServeInput: '{ dataDir: "./jimubotsData", port: 30186, host: "127.0.0.1" }',
      bootPhase: 'READY',
      skeletonLines: '480/600',
      dagLayer: 'All 5 Layers Green',
      loadedPlugins: '12/12 ALL MOUNTED',
      schemaVersions: '{ core: 8, ctlist: 4, trace: 3 }',
      registeredTools: '[create_workspace, read_file, write_file, exec, ctlist_bid]',
      httpRoutesCount: '58 (含 /ctlist & /playground)',
      feishuConnected: 'true (WSClient online)',
      serviceReady: 'true (127.0.0.1:30186)',
    },
    changedKeys: ['bootPhase', 'dagLayer', 'httpRoutesCount', 'serviceReady'],
  },
];

/** 场景 2 节点：飞书消息从萧和大管家入站到回复结束全链路。 */
const FEISHU_E2E_NODES: readonly ArchCanvasNode[] = [
  {
    id: 'feishu-in',
    label: 'feishu WSClient',
    subtitle: '萧和大管家事件入站',
    shape: 'service',
    x: 120,
    y: 96,
    layerTag: 'Inbound',
  },
  {
    id: 'pair-check',
    label: '/pair 或白名单校验',
    subtitle: '恒定时间认主与权限核验',
    shape: 'decision',
    x: 370,
    y: 96,
    layerTag: 'Auth Gate',
  },
  {
    id: 'gate-before-model',
    label: '关口一 before-model',
    subtitle: 'bots 自知 → contextFit MD5',
    shape: 'event',
    x: 635,
    y: 96,
    layerTag: 'Gate 1',
  },
  {
    id: 'model-pi',
    label: 'modelPi 推理',
    subtitle: 'deepseek-v4.1-flash',
    shape: 'service',
    x: 865,
    y: 96,
    layerTag: 'LLM',
  },
  {
    id: 'sec-precheck',
    label: 'security-gate 预审',
    subtitle: 'SEC-03 路径 / SEC-04 命令',
    shape: 'decision',
    x: 840,
    y: 286,
    layerTag: 'Risk Check',
  },
  {
    id: 'sec01-gate',
    label: 'SEC-01 人工审批闸门',
    subtitle: 'requireVerified 老板确认',
    shape: 'decision',
    x: 525,
    y: 286,
    layerTag: 'SEC-01',
  },
  {
    id: 'runtime-tools',
    label: 'runtime-tools',
    subtitle: 'create_workspace / file / exec',
    shape: 'service',
    x: 190,
    y: 286,
    layerTag: 'Sandbox',
  },
  {
    id: 'gate-after-tool',
    label: '关口四 tool/after-call',
    subtitle: 'SEC-02 密钥与敏感字段脱敏',
    shape: 'event',
    x: 190,
    y: 472,
    layerTag: 'Gate 4',
  },
  {
    id: 'trace-db',
    label: 'trace 轨迹落库',
    subtitle: 'SQLite 审计事件与耗时记账',
    shape: 'service',
    x: 525,
    y: 472,
    layerTag: 'Audit',
  },
  {
    id: 'feishu-out',
    label: 'feishu 4000B 分段回传',
    subtitle: '纯文本安全切片回复飞书',
    shape: 'service',
    x: 840,
    y: 472,
    layerTag: 'Outbound',
  },
];

/** 场景 2 连线：覆盖放行主路径、拒绝审批旁路、SEC-03 越界直截旁路。 */
const FEISHU_E2E_EDGES: readonly ArchCanvasEdge[] = [
  { id: 'f-in-pair', from: 'feishu-in', to: 'pair-check', label: 'message.receive' },
  { id: 'f-pair-g1', from: 'pair-check', to: 'gate-before-model', label: '已认主' },
  { id: 'f-g1-pi', from: 'gate-before-model', to: 'model-pi', label: '前缀指纹锁定' },
  { id: 'f-pi-pre', from: 'model-pi', to: 'sec-precheck', label: 'tool_call' },
  { id: 'f-pre-sec01', from: 'sec-precheck', to: 'sec01-gate', label: '需人工审批' },
  {
    id: 'f-pre-trace-sec03',
    from: 'sec-precheck',
    to: 'trace-db',
    label: 'SEC-03 越界拦截',
    variant: 'danger',
  },
  { id: 'f-sec01-rt', from: 'sec01-gate', to: 'runtime-tools', label: '老板放行' },
  {
    id: 'f-sec01-trace-deny',
    from: 'sec01-gate',
    to: 'trace-db',
    label: '老板拒绝',
    variant: 'warn',
  },
  { id: 'f-rt-g4', from: 'runtime-tools', to: 'gate-after-tool', label: '原始输出' },
  { id: 'f-g4-trace', from: 'gate-after-tool', to: 'trace-db', label: '脱敏后结果' },
  { id: 'f-trace-out', from: 'trace-db', to: 'feishu-out', label: '回传用户' },
];

/** 场景 2 共同前缀步骤（Step 1~5），用于 3 条分支共享并保持状态严谨演进。 */
const FEISHU_SHARED_PREFIX_STEPS: readonly ArchScenarioStep[] = [
  {
    stepNumber: 1,
    title: '飞书 WSClient 收到萧和大管家入站消息',
    roleLabel: '□ feishu WSClient',
    summary:
      '老板在飞书向「萧和大管家」发送指令，长连接客户端完成事件去重（eventId 幂等）并提取发送者 open_id 与文本正文。',
    activeNodeIds: ['feishu-in'],
    activeEdgeIds: [],
    tone: 'normal',
    variables: {
      channel: 'feishu-ws',
      botName: '萧和大管家',
      senderOpenId: 'ou_boss_8f3a',
      verifiedOwner: 'pending',
      thinkingEffort: 'unset',
      contextMd5: '—',
      modelId: '—',
      toolIntent: '—',
      approvalDecision: '—',
      redactedSecrets: '0',
      replyChunks: '0',
    },
    changedKeys: ['channel', 'botName', 'senderOpenId', 'verifiedOwner'],
  },
  {
    stepNumber: 2,
    title: '/pair 一次性配对码或老板白名单核验',
    roleLabel: '△ 决策：身份与白名单校验',
    summary:
      '命中老板白名单 ou_boss_8f3a（若首次对话则通过 /pair 恒定时间比对 6 位配对码自动认主），放行进入主会话总线。',
    activeNodeIds: ['pair-check'],
    activeEdgeIds: ['f-in-pair'],
    tone: 'normal',
    variables: {
      channel: 'feishu-ws',
      botName: '萧和大管家',
      senderOpenId: 'ou_boss_8f3a',
      verifiedOwner: 'true (whitelist match)',
      thinkingEffort: 'unset',
      contextMd5: '—',
      modelId: '—',
      toolIntent: '—',
      approvalDecision: '—',
      redactedSecrets: '0',
      replyChunks: '0',
    },
    changedKeys: ['verifiedOwner'],
  },
  {
    stepNumber: 3,
    title: '关口一（前半）：bots 注入自知简报并封顶思考档位',
    roleLabel: '◇ 关口一：session/before-model (bots)',
    summary:
      '按顺序锁先执行 bots 钩子：动态注入 [运行时环境自知]（含工作区边界与已启用工具清单），并将 thinkingEffort 封顶为 medium 控制延迟与成本。',
    activeNodeIds: ['gate-before-model'],
    activeEdgeIds: ['f-pair-g1'],
    tone: 'normal',
    variables: {
      channel: 'feishu-ws',
      botName: '萧和大管家',
      senderOpenId: 'ou_boss_8f3a',
      verifiedOwner: 'true (whitelist match)',
      thinkingEffort: 'medium (capped from high)',
      contextMd5: 'pending',
      modelId: '—',
      toolIntent: '—',
      approvalDecision: '—',
      redactedSecrets: '0',
      replyChunks: '0',
    },
    changedKeys: ['thinkingEffort', 'contextMd5'],
  },
  {
    stepNumber: 4,
    title: '关口一（后半）：contextFit 计算 MD5 与工具确定性排序',
    roleLabel: '◇ 关口一：session/before-model (contextFit)',
    summary:
      'contextFit 将工具声明按名称字典序稳定排序并计算 Prompt 前缀 MD5 指纹，确保命中上游 KV Prefix Cache，同时监测上下文未超 80% 压缩线。',
    activeNodeIds: ['gate-before-model'],
    activeEdgeIds: ['f-pair-g1'],
    tone: 'normal',
    variables: {
      channel: 'feishu-ws',
      botName: '萧和大管家',
      senderOpenId: 'ou_boss_8f3a',
      verifiedOwner: 'true (whitelist match)',
      thinkingEffort: 'medium (capped from high)',
      contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
      modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
      toolIntent: '—',
      approvalDecision: '—',
      redactedSecrets: '0',
      replyChunks: '0',
    },
    changedKeys: ['contextMd5', 'modelId'],
  },
  {
    stepNumber: 5,
    title: 'modelPi 调用大模型并产出结构化工具调用意图',
    roleLabel: '□ modelPi 推理引擎',
    summary:
      'modelPi 携带锁定后的上下文调用 magpie/workbuddy/deepseek-v4.1-flash，模型决策调用 runtime-tools 完成老板任务。',
    activeNodeIds: ['model-pi'],
    activeEdgeIds: ['f-g1-pi'],
    tone: 'normal',
    variables: {
      channel: 'feishu-ws',
      botName: '萧和大管家',
      senderOpenId: 'ou_boss_8f3a',
      verifiedOwner: 'true (whitelist match)',
      thinkingEffort: 'medium (capped from high)',
      contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
      modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
      toolIntent: 'create_workspace + exec',
      approvalDecision: 'awaiting_precheck',
      redactedSecrets: '0',
      replyChunks: '0',
    },
    changedKeys: ['toolIntent', 'approvalDecision'],
  },
];

/** 场景 2 分支 A：审批放行（共 10 步）。 */
const FEISHU_BRANCH_APPROVE: ArchScenarioBranch = {
  id: 'branch-approve',
  label: '分支 A：审批放行',
  badge: '正常闭环',
  tone: 'normal',
  steps: [
    ...FEISHU_SHARED_PREFIX_STEPS,
    {
      stepNumber: 6,
      title: 'security-gate 风险预审通过（路径在工作区内）',
      roleLabel: '△ security-gate 风险预审',
      summary:
        '检查路径不含 ".." 且 realpath 落在 bot 专属工作区沙箱内，SEC-03/SEC-04 预检通过；因涉及写操作，转入 SEC-01 人工审批硬闸门。',
      activeNodeIds: ['sec-precheck'],
      activeEdgeIds: ['f-pi-pre'],
      tone: 'normal',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'create_workspace("q4-report")',
        approvalDecision: 'NEED_BOSS_APPROVAL',
        redactedSecrets: '0',
        replyChunks: '0',
      },
      changedKeys: ['toolIntent', 'approvalDecision'],
    },
    {
      stepNumber: 7,
      title: 'SEC-01 人工审批硬闸门：老板确认放行',
      roleLabel: '△ SEC-01 人工审批硬闸门',
      summary:
        '向老板推送审批卡片并校验 requireVerified=true（杜绝 AI 自审批 RCE）。老板点击「批准」，签发一次性执行票据。',
      activeNodeIds: ['sec01-gate'],
      activeEdgeIds: ['f-pre-sec01'],
      tone: 'success',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'create_workspace("q4-report")',
        approvalDecision: 'APPROVED (verified=true)',
        redactedSecrets: '0',
        replyChunks: '0',
      },
      changedKeys: ['approvalDecision'],
    },
    {
      stepNumber: 8,
      title: 'runtime-tools 在沙箱工作区内执行完成',
      roleLabel: '□ runtime-tools 沙箱执行',
      summary:
        '在隔离目录 workspaces/q4-report/ 内创建目录并写入初始化配置，产出结构化回执（含环境变量摘要待脱敏）。',
      activeNodeIds: ['runtime-tools'],
      activeEdgeIds: ['f-sec01-rt'],
      tone: 'normal',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'EXECUTED OK (18ms)',
        approvalDecision: 'APPROVED (verified=true)',
        redactedSecrets: 'pending_scan',
        replyChunks: '0',
      },
      changedKeys: ['toolIntent', 'redactedSecrets'],
    },
    {
      stepNumber: 9,
      title: '关口四 tool/after-call 脱敏 + trace 轨迹落库',
      roleLabel: '◇ 关口四 + □ trace 审计落库',
      summary:
        '关口四拦截工具输出，自动掩码 api_key 与 password_scrypt 等敏感键；随后 trace 将完整调用链、耗时与审批记录写入 SQLite。',
      activeNodeIds: ['gate-after-tool', 'trace-db'],
      activeEdgeIds: ['f-rt-g4', 'f-g4-trace'],
      tone: 'normal',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'EXECUTED OK (18ms)',
        approvalDecision: 'APPROVED (verified=true)',
        redactedSecrets: '2 keys masked (SEC-02)',
        replyChunks: 'preparing',
      },
      changedKeys: ['redactedSecrets', 'replyChunks'],
    },
    {
      stepNumber: 10,
      title: 'feishu 4000B 分段纯文本回传完成闭环',
      roleLabel: '□ feishu 4000B 分段回传',
      summary:
        '响应正文按 UTF-8 4000 字节上限切分为 2 段有序纯文本消息发回老板飞书会话，全链路零泄漏闭环结束。',
      activeNodeIds: ['feishu-out'],
      activeEdgeIds: ['f-trace-out'],
      tone: 'success',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'EXECUTED OK (18ms)',
        approvalDecision: 'APPROVED (verified=true)',
        redactedSecrets: '2 keys masked (SEC-02)',
        replyChunks: '2/2 sent (≤4000B/chunk)',
      },
      changedKeys: ['replyChunks'],
    },
  ],
};

/** 场景 2 分支 B：老板拒绝审批（共 9 步，安全跳过工具执行）。 */
const FEISHU_BRANCH_REJECT: ArchScenarioBranch = {
  id: 'branch-reject',
  label: '分支 B：老板拒绝审批',
  badge: '审批阻断',
  tone: 'warn',
  steps: [
    ...FEISHU_SHARED_PREFIX_STEPS,
    {
      stepNumber: 6,
      title: 'security-gate 风险预审：识别为高危命令需审批',
      roleLabel: '△ security-gate 风险预审',
      summary:
        '工具参数合法但属于修改型操作（exec 清理缓存），security-gate 挂起调用并派发 SEC-01 审批单等待老板拍板。',
      activeNodeIds: ['sec-precheck'],
      activeEdgeIds: ['f-pi-pre'],
      tone: 'warn',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'exec("clean-cache")',
        approvalDecision: 'WAITING_BOSS',
        redactedSecrets: '0',
        replyChunks: '0',
      },
      changedKeys: ['toolIntent', 'approvalDecision'],
    },
    {
      stepNumber: 7,
      title: 'SEC-01 硬闸门：老板点击「拒绝」，彻底中止工具执行',
      roleLabel: '△ SEC-01 审批拒绝',
      summary:
        '老板在飞书点击拒绝！decideApproval 将状态置为 REJECTED，runtime-tools 不会被触发，任何副作用都被阻断在闸门之外。',
      activeNodeIds: ['sec01-gate'],
      activeEdgeIds: ['f-pre-sec01'],
      tone: 'warn',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'SKIPPED (never executed)',
        approvalDecision: 'REJECTED_BY_OWNER',
        redactedSecrets: '0',
        replyChunks: '0',
      },
      changedKeys: ['toolIntent', 'approvalDecision'],
    },
    {
      stepNumber: 8,
      title: '旁路直达 trace 落库记录审批拒绝审计',
      roleLabel: '□ trace 审计落库',
      summary:
        '跳过 runtime-tools 与关口四，直接写入一条 APPROVAL_DENIED 轨迹记录，留存审批人、时间戳与被拦指令。',
      activeNodeIds: ['trace-db'],
      activeEdgeIds: ['f-sec01-trace-deny'],
      tone: 'warn',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'SKIPPED (never executed)',
        approvalDecision: 'REJECTED_BY_OWNER',
        redactedSecrets: '0 (no tool output)',
        replyChunks: 'preparing_cancel_notice',
      },
      changedKeys: ['redactedSecrets', 'replyChunks'],
    },
    {
      stepNumber: 9,
      title: 'feishu 回传取消回执给老板',
      roleLabel: '□ feishu 4000B 分段回传',
      summary:
        '萧和大管家向飞书回复「已按您的要求取消执行该操作，未修改任何文件」，闭环安全收口。',
      activeNodeIds: ['feishu-out'],
      activeEdgeIds: ['f-trace-out'],
      tone: 'warn',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'SKIPPED (never executed)',
        approvalDecision: 'REJECTED_BY_OWNER',
        redactedSecrets: '0 (no tool output)',
        replyChunks: '1/1 sent (cancel notice)',
      },
      changedKeys: ['replyChunks'],
    },
  ],
};

/** 场景 2 分支 C：越界路径 SEC-03 拦截（共 8 步，预审层当场熔断）。 */
const FEISHU_BRANCH_SEC03: ArchScenarioBranch = {
  id: 'branch-sec03',
  label: '分支 C：越界路径 SEC-03 拦截',
  badge: 'P0 红线熔断',
  tone: 'danger',
  steps: [
    ...FEISHU_SHARED_PREFIX_STEPS,
    {
      stepNumber: 6,
      title: 'security-gate 触发 SEC-03 红线熔断！',
      roleLabel: '△ SEC-03 路径穿越当场拦截',
      summary:
        '检测到模型传入越界路径 "../../etc/passwd"（含 ".." 逃逸工作区边界），SEC-03 立即零容忍熔断，连审批单都不发、彻底阻断！',
      activeNodeIds: ['sec-precheck'],
      activeEdgeIds: ['f-pi-pre'],
      tone: 'danger',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'BLOCKED: read_file("../../etc/passwd")',
        approvalDecision: 'SEC03_HARD_DENY',
        redactedSecrets: '0',
        replyChunks: '0',
      },
      changedKeys: ['toolIntent', 'approvalDecision'],
    },
    {
      stepNumber: 7,
      title: '红色旁路直连 trace 记录 SEC-03 告警事件',
      roleLabel: '□ trace P0 安全告警落库',
      summary:
        '跳过审批闸门与工具沙箱，将本次越界路径样本以 P0 级别写入审计轨迹表，便于后续红军复盘。',
      activeNodeIds: ['trace-db'],
      activeEdgeIds: ['f-pre-trace-sec03'],
      tone: 'danger',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'BLOCKED: read_file("../../etc/passwd")',
        approvalDecision: 'SEC03_HARD_DENY',
        redactedSecrets: 'audit_level=P0_SECURITY',
        replyChunks: 'preparing_sec03_alert',
      },
      changedKeys: ['redactedSecrets', 'replyChunks'],
    },
    {
      stepNumber: 8,
      title: 'feishu 向老板返回安全边界拦截提示',
      roleLabel: '□ feishu 4000B 分段回传',
      summary:
        '返回「[SEC-03 拦截] 请求路径越出当前工作区边界，已自动阻断」纯文本通知，不泄露宿主机真实绝对路径。',
      activeNodeIds: ['feishu-out'],
      activeEdgeIds: ['f-trace-out'],
      tone: 'danger',
      variables: {
        channel: 'feishu-ws',
        botName: '萧和大管家',
        senderOpenId: 'ou_boss_8f3a',
        verifiedOwner: 'true (whitelist match)',
        thinkingEffort: 'medium (capped from high)',
        contextMd5: 'md5:9b4e1c7a (CACHE HIT)',
        modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
        toolIntent: 'BLOCKED: read_file("../../etc/passwd")',
        approvalDecision: 'SEC03_HARD_DENY',
        redactedSecrets: 'audit_level=P0_SECURITY',
        replyChunks: '1/1 sent (SEC-03 block alert)',
      },
      changedKeys: ['replyChunks'],
    },
  ],
};

/** 形态 A 全部互动架构场景列表。 */
export const ARCH_SCENARIOS: readonly ArchScenario[] = [
  {
    id: 'boot-dag',
    title: '系统从零启动（CLI 命令 → createApp → 12 插件 5 层 DAG 逐层点亮）',
    shortLabel: '🚀 场景 1：CLI 启动 → 12 插件 DAG',
    description:
      '从真实启动命令 bun run src/Main.ts serve 出发，一步步透视参数解析、四件套极简骨架、DAG 拓扑排序与 12 插件逐层点亮。',
    nodes: BOOT_DAG_NODES,
    edges: BOOT_DAG_EDGES,
    branches: [
      {
        id: 'boot-main',
        label: '标准冷启动主路径',
        badge: '9 步点亮',
        tone: 'normal',
        steps: BOOT_DAG_STEPS,
      },
    ],
  },
  {
    id: 'feishu-e2e',
    title: '一条飞书消息从萧和大管家入站到回复结束全链路',
    shortLabel: '💬 场景 2：飞书消息全链路（3 分支）',
    description:
      '跟随老板的一条飞书消息穿过身份认主、关口一、大模型推理、安全预审、SEC-01 审批、关口四脱敏与 4000B 分段回传。',
    nodes: FEISHU_E2E_NODES,
    edges: FEISHU_E2E_EDGES,
    branches: [FEISHU_BRANCH_APPROVE, FEISHU_BRANCH_REJECT, FEISHU_BRANCH_SEC03],
  },
];

//==============================================================================
// 形态 B：8 节从 0 到 1 真实可运行多文件 JimuBots 实战课程
//==============================================================================

/** 形态 B 全部 8 节实战课程数据。 */
export const PLAYGROUND_LESSONS: readonly PlaygroundLesson[] = [
  {
    id: 'lesson-01-skeleton',
    order: 1,
    chapter: '一、极简骨架与容器',
    title: '01. 四件套极简骨架（Main + Resources + Sessions + Tools）',
    subtitle: '为什么 JimuBots 坚持去注释纯代码 ≤ 600 行且零反向依赖业务插件',
    goal: '理解四件套各自职责边界，亲手验证工具注册箱与会话四关口是如何零耦合运转的。',
    keyPoints: [
      'Main.ts 只负责创建 Cordis 容器与装配插件，不写任何具体业务逻辑。',
      'Resources.ts 管全局配置与只读资源快照；Sessions.ts 管会话状态与四关口触发。',
      'Tools.ts 是纯工具注册箱，插件把工具放进来，大模型通过它发现并调用工具。',
      'JM010 硬红线：四件套绝不反向 import 任何 plugins/*，纯代码合计严控 ≤ 600 行。',
    ],
    challenge:
      '试着在下方参数栏把「工具名」改成 `ctlist_create`，或调高「当前骨架行数」超过 600 观察守卫报警！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'sessionId',
        label: '会话 ID',
        type: 'text',
        defaultValue: 'sess_feishu_001',
      },
      {
        key: 'toolName',
        label: '注册测试工具名',
        type: 'text',
        defaultValue: 'create_workspace',
      },
      {
        key: 'skeletonCodeLines',
        label: '骨架纯代码行数',
        type: 'number',
        defaultValue: 480,
        hint: 'JM010 红线上限 600 行',
      },
    ],
    files: [
      {
        name: 'Tools.ts',
        role: '纯工具注册箱（骨架组件之一）',
        code: `// Tools.ts — JimuBots 四件套之纯工具注册箱（零业务耦合）
export function createToolRegistry() {
  const registeredMap = new Map();

  function register(toolDef) {
    if (!toolDef.name) {
      throw new Error('工具名不能为空');
    }
    registeredMap.set(toolDef.name, toolDef);
  }

  function listSortedNames() {
    return Array.from(registeredMap.keys()).sort();
  }

  function invoke(name, payload) {
    const target = registeredMap.get(name);
    if (!target) {
      throw new Error('未找到已注册工具: ' + name);
    }
    return target.handler(payload);
  }

  return { register, listSortedNames, invoke };
}`,
      },
      {
        name: 'Sessions.ts',
        role: '会话容器与关口触发器',
        code: `// Sessions.ts — 四件套之会话与关口调度器
export function createSessionBus() {
  const beforeModelHooks = [];

  function onBeforeModel(hookFn) {
    beforeModelHooks.push(hookFn);
  }

  function runTurn(sessionId, userPrompt, toolNames) {
    const draft = {
      sessionId,
      userPrompt,
      systemNotes: [],
      sortedTools: toolNames,
    };
    for (const hookFn of beforeModelHooks) {
      hookFn(draft);
    }
    return draft;
  }

  return { onBeforeModel, runTurn };
}`,
      },
      {
        name: 'run.ts',
        role: 'Main 装配与 JM010 行数红线校验',
        code: `// run.ts — 模拟 Main.ts 装配四件套并校验 JM010 行数红线
import { createToolRegistry } from './Tools.ts';
import { createSessionBus } from './Sessions.ts';

const MAX_SKELETON_LINES = 600;
const currentLines = Number(params.skeletonCodeLines);
const jm010Pass = currentLines <= MAX_SKELETON_LINES;

watch('skeletonBudget', {
  currentLines,
  limit: MAX_SKELETON_LINES,
  status: jm010Pass ? 'PASS (健康)' : 'FAIL (超 600 行红线!)',
});

const tools = createToolRegistry();
const sessions = createSessionBus();

// 由外部插件向骨架注册工具（单向依赖）
tools.register({
  name: String(params.toolName),
  handler: (arg) => ({ ok: true, echoed: arg }),
});
tools.register({
  name: 'read_file',
  handler: (arg) => ({ ok: true, file: arg }),
});

sessions.onBeforeModel((draft) => {
  draft.systemNotes.push('骨架版本: JimuBots v0.8');
});

const sortedTools = tools.listSortedNames();
const turnContext = sessions.runTurn(
  String(params.sessionId),
  '帮我初始化工作区',
  sortedTools,
);

const callResult = tools.invoke(String(params.toolName), { dir: 'demo' });

watch('sortedTools', sortedTools);
watch('turnContext', turnContext);
watch('callResult', callResult);

console.log('骨架纯代码:', currentLines + '/' + MAX_SKELETON_LINES);
console.log('已注册工具（字典序）:', sortedTools.join(', '));
console.log('工具回执:', JSON.stringify(callResult));
assert(jm010Pass, 'JM010 红线失败：四件套纯代码超过 600 行！');`,
      },
    ],
    quiz: {
      question: '关于 JimuBots 四件套骨架（Main/Resources/Sessions/Tools）的 JM010 红线，哪项说法正确？',
      options: [
        '四件套总行数（含注释）不能超过 600 行，所以尽量不写注释',
        '四件套去注释纯代码合计 ≤ 600 行，且严禁反向 import 任何 plugins/*',
        'Sessions.ts 可以直接 import feishu 插件发消息，减少转发开销',
        '所有 12 个插件的代码加起来必须 ≤ 600 行',
      ],
      correctIndex: 1,
      explanation:
        'JM010 规定四件套「去注释纯代码」合计 ≤ 600 行（注释与空行不计入，鼓励写清晰中文注释），且严禁非 plugins 骨架反向导入任何 plugins/*。',
    },
  },
  {
    id: 'lesson-02-dag',
    order: 2,
    chapter: '一、极简骨架与容器',
    title: '02. 12 插件严格 5 层 DAG 依赖排序与旧名幂等别名',
    subtitle: '用 Kahn 拓扑排序杜绝循环依赖，同时兼容旧配置文件插件名',
    goal: '掌握 12 插件如何按 5 层有向无环图（DAG）稳定排序，并体验注入循环依赖时的 Fail-Fast 拦截。',
    keyPoints: [
      '全部 12 个规范插件分布在 Layer 0~4：底层 db/auth 最先就绪，顶层 feishu/web-api 最后暴露入口。',
      '旧配置里的历史名称（如 bitable→ctlist、bots→agent-core、web→web-api）先做幂等别名归一与去重。',
      '启动期执行 Kahn 拓扑排序：若排序结果少于节点总数，立即判定存在循环依赖并 Fail-Fast 拒绝启动。',
    ],
    challenge:
      '把下方「模拟旧配置列表」加上 `bitable, bots` 看幂等去重效果，再勾选「注入循环依赖」验证环路熔断！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'rawAliases',
        label: '模拟旧配置插件名（逗号分隔）',
        type: 'text',
        defaultValue: 'db, auth, bots, bitable, web, feishu',
      },
      {
        key: 'injectCycle',
        label: '注入非法循环依赖（db → web-api）',
        type: 'boolean',
        defaultValue: false,
      },
    ],
    files: [
      {
        name: 'PluginGraph.ts',
        role: '12 插件规范清单、旧名别名与 DAG 拓扑排序器',
        code: `// PluginGraph.ts — 12 插件 5 层 DAG 与旧名幂等归一
export const PLUGIN_ALIAS_MAP = {
  bitable: 'ctlist',
  bots: 'agent-core',
  web: 'web-api',
  security: 'security-gate',
};

export const PLUGIN_DEPS = {
  db: [],
  auth: [],
  'security-gate': ['db', 'auth'],
  programs: ['db', 'auth'],
  'runtime-tools': ['security-gate'],
  trace: ['security-gate', 'db'],
  memory: ['programs', 'db'],
  ctlist: ['runtime-tools', 'db'],
  'agent-core': ['trace', 'memory', 'programs'],
  collab: ['memory', 'agent-core'],
  feishu: ['agent-core', 'security-gate'],
  'web-api': ['ctlist', 'agent-core', 'collab', 'auth'],
};

export function normalizePluginNames(rawList) {
  const uniqueSet = new Set();
  for (const rawItem of rawList) {
    const trimmed = rawItem.trim();
    if (!trimmed) continue;
    const canonical = PLUGIN_ALIAS_MAP[trimmed] || trimmed;
    uniqueSet.add(canonical);
  }
  return Array.from(uniqueSet);
}

export function sortPluginsByDag(depsGraph) {
  const nodes = Object.keys(depsGraph);
  const inDegree = {};
  const dependents = {};
  for (const name of nodes) {
    inDegree[name] = 0;
    dependents[name] = [];
  }
  for (const name of nodes) {
    for (const dep of depsGraph[name]) {
      inDegree[name] += 1;
      dependents[dep].push(name);
    }
  }

  let currentWave = nodes.filter((n) => inDegree[n] === 0).sort();
  const layers = [];
  let visitedCount = 0;

  while (currentWave.length > 0) {
    layers.push(currentWave);
    visitedCount += currentWave.length;
    const nextWave = [];
    for (const readyNode of currentWave) {
      for (const child of dependents[readyNode]) {
        inDegree[child] -= 1;
        if (inDegree[child] === 0) {
          nextWave.push(child);
        }
      }
    }
    currentWave = nextWave.sort();
  }

  if (visitedCount !== nodes.length) {
    throw new Error('DAG 校验失败：检测到插件循环依赖，拒绝启动！');
  }
  return layers;
}`,
      },
      {
        name: 'run.ts',
        role: '执行旧名归一与 5 层 DAG 启动推演',
        code: `// run.ts — 验证旧名幂等映射与 12 插件分层启动
import { PLUGIN_DEPS, normalizePluginNames, sortPluginsByDag } from './PluginGraph.ts';

const rawList = String(params.rawAliases).split(',');
const normalizedNames = normalizePluginNames(rawList);
watch('normalizedConfigNames', normalizedNames);
console.log('旧名归一去重结果:', normalizedNames.join(' -> '));

// 深拷贝依赖图，按需模拟非法循环依赖
const graphCopy = {};
for (const key of Object.keys(PLUGIN_DEPS)) {
  graphCopy[key] = [...PLUGIN_DEPS[key]];
}
if (Boolean(params.injectCycle)) {
  graphCopy.db.push('web-api');
  console.warn('已注入非法反向边: db -> web-api');
}

const layers = sortPluginsByDag(graphCopy);
const layeredReport = layers.map((items, idx) => 'Layer ' + idx + ': ' + items.join(', '));

watch('dagLayerCount', layers.length);
watch('orderedLayers', layeredReport);

for (const line of layeredReport) {
  console.log(line);
}
assert(layers[0].includes('db') && layers[0].includes('auth'), 'Layer 0 必须包含 db 与 auth');`,
      },
    ],
    quiz: {
      question: '当旧配置里同时写了 `bots` 和 `agent-core`，或者某个底层插件反向依赖了 `web-api` 时，JimuBots 会如何处理？',
      options: [
        '忽略旧名导致功能缺失，循环依赖则随机先加载一个',
        '旧名幂等归一去重为 `agent-core`；循环依赖由 Kahn 拓扑排序检测并 Fail-Fast 报错拒启',
        '自动把 `web-api` 降级到 Layer 0 启动',
        '运行时延迟到收到第一条消息再报错',
      ],
      correctIndex: 1,
      explanation:
        '旧名通过别名表幂等归一并去重；所有插件在启动期经 DAG 拓扑排序校验，只要存在环路立刻 Fail-Fast 报错，杜绝隐蔽的半初始化故障。',
    },
  },
  {
    id: 'lesson-03-gate1',
    order: 3,
    chapter: '二、核心执行流水线',
    title: '03. 关口一（session/before-model）：bots → contextFit → modelPi 顺序锁与自知简报',
    subtitle: '揭秘为什么三个核心钩子的注册顺序绝对不能颠倒',
    goal: '亲手跑通关口一三段流水线：环境自知注入、thinkingEffort 封顶、工具字典排序与模型路由。',
    keyPoints: [
      '关口一是 Cordis `ctx.serial("session/before-model")` 串行拦门关口，前一步产出直接喂给后一步。',
      '1) bots 先执行：注入 `[运行时环境自知]` 简报，并按策略将 `thinkingEffort` 封顶为 `medium`。',
      '2) contextFit 居中：将工具清单按字典序重排并生成稳定前缀哈希，保障 KV Cache 命中率。',
      '3) modelPi 殿后：消费最终锁定好的 Prompt 与工具表发起上游模型推理。',
    ],
    challenge:
      '把「请求思考档位」调成 `high` 看 bots 如何封顶到 `medium`，再勾选「打乱注册顺序」观察顺序锁报错！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'botName',
        label: '执行机器人名称',
        type: 'text',
        defaultValue: '萧和大管家',
      },
      {
        key: 'requestedEffort',
        label: '请求思考档位',
        type: 'select',
        defaultValue: 'high',
        options: ['low', 'medium', 'high'],
      },
      {
        key: 'breakOrderLock',
        label: '故意颠倒顺序（先跑 contextFit）',
        type: 'boolean',
        defaultValue: false,
      },
    ],
    files: [
      {
        name: 'Bots.ts',
        role: '步骤 1：注入运行时环境自知与封顶 thinkingEffort',
        code: `// Bots.ts — 关口一第 1 棒：注入 [运行时环境自知] 与思考档位封顶
const EFFORT_RANK = { low: 1, medium: 2, high: 3 };

export function runBotsHook(req) {
  req.stageTrace.push('bots');
  const requested = req.thinkingEffort || 'low';
  let cappedEffort = requested;
  if ((EFFORT_RANK[requested] || 1) > EFFORT_RANK.medium) {
    cappedEffort = 'medium';
  }
  req.thinkingEffort = cappedEffort;
  req.systemPrompt = [
    '[运行时环境自知]',
    'bot=' + req.botName,
    'workspace=isolated-sandbox',
    'security=SEC-01..05 active',
    req.systemPrompt,
  ].join('\\n');
  return req;
}`,
      },
      {
        name: 'ContextFit.ts',
        role: '步骤 2：校验顺序锁 + 工具字典序 + 前缀指纹',
        code: `// ContextFit.ts — 关口一第 2 棒：顺序锁校验与前缀指纹计算
export function simpleFingerprint(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 'fp_' + (hash >>> 0).toString(16).padStart(8, '0');
}

export function runContextFitHook(req) {
  if (!req.stageTrace.includes('bots')) {
    throw new Error('顺序锁违规：contextFit 必须在 bots 注入自知简报之后执行！');
  }
  req.stageTrace.push('contextFit');
  req.tools = [...req.tools].sort();
  req.prefixHash = simpleFingerprint(req.systemPrompt + '|' + req.tools.join(','));
  return req;
}`,
      },
      {
        name: 'run.ts',
        role: '关口一串行流水线演练',
        code: `// run.ts — 串行驱动 bots -> contextFit -> modelPi
import { runBotsHook } from './Bots.ts';
import { runContextFitHook } from './ContextFit.ts';

const requestDraft = {
  botName: String(params.botName),
  thinkingEffort: String(params.requestedEffort),
  systemPrompt: '请简明回答老板问题并严守安全红线。',
  tools: ['write_file', 'create_workspace', 'read_file', 'ctlist_bid'],
  stageTrace: [],
  prefixHash: '',
  modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
};

const pipeline = Boolean(params.breakOrderLock)
  ? [runContextFitHook, runBotsHook]
  : [runBotsHook, runContextFitHook];

for (const stepFn of pipeline) {
  stepFn(requestDraft);
}
requestDraft.stageTrace.push('modelPi');

watch('stageTrace', requestDraft.stageTrace);
watch('thinkingEffort', requestDraft.thinkingEffort);
watch('sortedTools', requestDraft.tools);
watch('prefixHash', requestDraft.prefixHash);
watch('systemPromptPreview', requestDraft.systemPrompt);

console.log('关口一执行顺序:', requestDraft.stageTrace.join(' -> '));
console.log('封顶后思考档位:', requestDraft.thinkingEffort);
console.log('锁定前缀指纹:', requestDraft.prefixHash);
assert(requestDraft.thinkingEffort !== 'high', 'thinkingEffort 必须被封顶在 medium 以内');`,
      },
    ],
    quiz: {
      question: '为什么关口一（session/before-model）必须严格锁定 `bots → contextFit → modelPi` 的执行顺序？',
      options: [
        '只是按字母顺序好看，实际先后不影响结果',
        'bots 必须先注入环境自知与裁剪配置，contextFit 才能基于完整前缀算指纹与压缩，最后 modelPi 才能发出锁定请求',
        '因为 modelPi 必须先调用模型，再让 bots 补写系统提示词',
        '为了把三个插件合并成一个文件',
      ],
      correctIndex: 1,
      explanation:
        '若顺序颠倒，contextFit 算出的上下文窗口和缓存前缀指纹就会漏掉 bots 注入的环境自知与工具表，导致缓存失效甚至上下文超限。',
    },
  },
  {
    id: 'lesson-04-security',
    order: 4,
    chapter: '三、P0 安全硬闸门',
    title: '04. SEC-01 / SEC-02 / SEC-03 安全红线（路径穿越拦截与密钥脱敏）',
    subtitle: '从第 0 天起原生焊死的 P0 安全底线实战演练',
    goal: '动手测试三条核心安全铁律：禁止 AI 自审批（SEC-01）、密钥与哈希深度脱敏（SEC-02）、工作区路径穿越拦截（SEC-03）。',
    keyPoints: [
      'SEC-01：decideApproval 强制校验 `verified === true`，绝不允许未核验来源或 AI 自己批准高危操作。',
      'SEC-02：输出与配置快照递归掩码 `api_key`、`token`、`password_scrypt`、`password_sha256` 等敏感字段。',
      'SEC-03：文件访问入口直接拒绝 `..`、前导 `/` 与盘符（如 `C:`），并核验归属工作区前缀。',
    ],
    challenge:
      '把「目标路径」改成 `../../etc/passwd` 或把「审批已验真」改为关，观察红军攻击是如何被当场拦截的！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'targetPath',
        label: '请求访问的相对路径',
        type: 'text',
        defaultValue: 'reports/q4-summary.md',
      },
      {
        key: 'approvalVerified',
        label: 'SEC-01 审批来源 verified',
        type: 'boolean',
        defaultValue: true,
      },
      {
        key: 'rawApiKey',
        label: '模拟日志中混入的密钥',
        type: 'text',
        defaultValue: 'sk-live-9876543210abcdef',
      },
    ],
    files: [
      {
        name: 'Security.ts',
        role: 'SEC-01 / SEC-02 / SEC-03 统一安全守卫',
        code: `// Security.ts — JimuBots P0 安全守卫核心实现
const SENSITIVE_KEY_RE = /(api_?key|secret|token|password_scrypt|password_sha256|password)/iu;

export function assertSec01Approval(decision) {
  if (!decision.verified) {
    return { allowed: false, code: 'SEC-01', reason: '拒绝未验真审批（防自审批 RCE）' };
  }
  return { allowed: true, code: 'OK', reason: '已通过老板身份验真' };
}

export function checkSec03WorkspacePath(relativePath) {
  const normalized = String(relativePath || '').replace(/\\\\/g, '/').trim();
  if (!normalized) {
    return { allowed: false, code: 'SEC-03', reason: '路径不能为空' };
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) {
    return { allowed: false, code: 'SEC-03', reason: '禁止绝对路径或盘符访问' };
  }
  const parts = normalized.split('/');
  if (parts.includes('..')) {
    return { allowed: false, code: 'SEC-03', reason: '检测到 ".." 路径穿越攻击，已熔断' };
  }
  return { allowed: true, code: 'OK', resolved: 'workspace/' + normalized };
}

export function redactSec02Object(inputObj) {
  const maskedKeys = [];
  const safeCopy = {};
  for (const key of Object.keys(inputObj)) {
    const val = inputObj[key];
    if (SENSITIVE_KEY_RE.test(key)) {
      maskedKeys.push(key);
      safeCopy[key] = '***REDACTED***';
      continue;
    }
    safeCopy[key] = val;
  }
  return { safeCopy, maskedKeys };
}`,
      },
      {
        name: 'run.ts',
        role: '三大红线联合红军演练',
        code: `// run.ts — 同时演练 SEC-01 审批、SEC-02 脱敏与 SEC-03 路径边界
import {
  assertSec01Approval,
  checkSec03WorkspacePath,
  redactSec02Object,
} from './Security.ts';

const sec01 = assertSec01Approval({
  approver: 'boss',
  verified: Boolean(params.approvalVerified),
});

const sec03 = checkSec03WorkspacePath(String(params.targetPath));

const rawOutput = {
  model: 'deepseek-v4.1-flash',
  api_key: String(params.rawApiKey),
  password_scrypt: 'scrypt$16384$fakehash',
  note: '工具回执正文',
};
const sec02 = redactSec02Object(rawOutput);

watch('SEC-01 审批校验', sec01);
watch('SEC-03 路径校验', sec03);
watch('SEC-02 脱敏结果', sec02.safeCopy);
watch('已脱敏字段清单', sec02.maskedKeys);

console.log('SEC-01:', sec01.code, '-', sec01.reason);
console.log('SEC-03:', sec03.code, '-', sec03.resolved || sec03.reason);
console.log('SEC-02 脱敏字段数:', sec02.maskedKeys.length);

assert(!JSON.stringify(sec02.safeCopy).includes(String(params.rawApiKey)), 'SEC-02 泄露了明文密钥！');`,
      },
    ],
    quiz: {
      question: '以下哪项操作会触发 SEC-03 路径边界红线拦截？',
      options: [
        '读取工作区内的 `notes/today.md`',
        '读取 `../config.yaml` 或绝对路径 `/etc/hosts`',
        '列出当前工作区根目录文件',
        '对工具输出里的 `password_scrypt` 做掩码',
      ],
      correctIndex: 1,
      explanation:
        'SEC-03 在入口层拒绝一切含 `..`、前导 `/` 或盘符的路径，并在文件命中后进一步用 `realpath` 核验绝不越出工作区边界。',
    },
  },
  {
    id: 'lesson-05-feishu-pair',
    order: 5,
    chapter: '三、P0 安全硬闸门',
    title: '05. 飞书一次性配对码自动认主（/pair + 恒定时间比对）',
    subtitle: '零手填 open_id：为什么用恒定时间比对 + 一次性销毁防暴力猜解',
    goal: '实现飞书 Bot 的 `/pair <6位码>` 自动认主流程，理解恒定时间字符串比对与错误次数熔断机制。',
    keyPoints: [
      '首次安装启动后，后端生成一次性高熵配对码并设定有效期（如 10 分钟）。',
      '老板在飞书私聊发送 `/pair <配对码>`，使用恒定时间 XOR 累积比对（杜绝计时侧信道攻击）。',
      '匹配成功后立即将发送者 `open_id` 写入老板白名单并永久销毁该配对码（一次性使用）。',
      '连续输错超过阈值立即锁定配对码，防止公网或群聊内暴力撞库。',
    ],
    challenge:
      '把「飞书发送的指令」改成 `/pair 000000` 观察错误计数递增，再改回 `/pair 849207` 见证认主并销毁一次性码！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'activeCode',
        label: '服务端生成的一次性配对码',
        type: 'text',
        defaultValue: '849207',
      },
      {
        key: 'incomingText',
        label: '飞书收到的指令',
        type: 'text',
        defaultValue: '/pair 849207',
      },
      {
        key: 'senderOpenId',
        label: '发送者 open_id',
        type: 'text',
        defaultValue: 'ou_boss_xiaohe_01',
      },
    ],
    files: [
      {
        name: 'Pairing.ts',
        role: '恒定时间比对与一次性认主状态机',
        code: `// Pairing.ts — 飞书 /pair 恒定时间比对与一次性认主引擎
export function constantTimeEqual(leftStr, rightStr) {
  const maxLen = Math.max(leftStr.length, rightStr.length);
  let diffMask = leftStr.length ^ rightStr.length;
  for (let i = 0; i < maxLen; i += 1) {
    const a = i < leftStr.length ? leftStr.charCodeAt(i) : 0;
    const b = i < rightStr.length ? rightStr.charCodeAt(i) : 0;
    diffMask |= a ^ b;
  }
  return diffMask === 0;
}

export function createPairingManager(initialCode) {
  const state = {
    activeCode: initialCode,
    failedAttempts: 0,
    maxAttempts: 5,
    ownerWhitelist: [],
  };

  function handleMessage(senderOpenId, text) {
    const trimmed = String(text || '').trim();
    if (!trimmed.startsWith('/pair ')) {
      return { ok: false, reason: '非 /pair 指令' };
    }
    if (!state.activeCode) {
      return { ok: false, reason: '配对码已失效或已被使用（一次性销毁）' };
    }
    const candidate = trimmed.slice(6).trim();
    const matched = constantTimeEqual(candidate, state.activeCode);
    if (!matched) {
      state.failedAttempts += 1;
      if (state.failedAttempts >= state.maxAttempts) {
        state.activeCode = null;
      }
      return { ok: false, reason: '配对码错误，已累计失败 ' + state.failedAttempts + ' 次' };
    }

    state.ownerWhitelist.push(senderOpenId);
    state.activeCode = null;
    return { ok: true, reason: '认主成功！已写入白名单并销毁一次性配对码' };
  }

  return { state, handleMessage };
}`,
      },
      {
        name: 'run.ts',
        role: '模拟老板发送 /pair 与二次重放测试',
        code: `// run.ts — 演练首次认主 + 二次重放拦截
import { createPairingManager } from './Pairing.ts';

const manager = createPairingManager(String(params.activeCode));

const firstAttempt = manager.handleMessage(
  String(params.senderOpenId),
  String(params.incomingText),
);

// 模拟黑客拿同一串码二次重放
const replayAttempt = manager.handleMessage(
  'ou_attacker_999',
  String(params.incomingText),
);

watch('firstAttempt', firstAttempt);
watch('replayAttempt', replayAttempt);
watch('pairingState', manager.state);

console.log('首次 /pair 结果:', firstAttempt.ok, '-', firstAttempt.reason);
console.log('二次重放拦截结果:', replayAttempt.ok, '-', replayAttempt.reason);
assert(!replayAttempt.ok, '一次性配对码绝不允许二次重放成功！');`,
      },
    ],
    quiz: {
      question: '为什么飞书 `/pair` 认主既要做「恒定时间比对」，又要在成功后「立刻销毁配对码」？',
      options: [
        '恒定时间比对更快，销毁是为了省内存',
        '恒定时间比对防计时侧信道猜解，一次性销毁防他人截获或二次重放冒领主人身份',
        '飞书 API 限制配对码只能读一次',
        '只是为了让代码看起来更复杂',
      ],
      correctIndex: 1,
      explanation:
        '恒定时间比对让每一位的比对耗时一致（防侧信道逐位猜解），成功认主后立即销毁则杜绝同一配对码被二次重放攻击。',
    },
  },
  {
    id: 'lesson-06-workspace',
    order: 6,
    chapter: '四、运行时工具与沙箱',
    title: '06. Bot 自主创建工作区（create_workspace 沙箱核验）',
    subtitle: '让 AI 既能自主建项目目录干活，又绝不可能碰坏宿主机其他目录',
    goal: '实现 `create_workspace` 的命名白名单校验、目录沙箱拼装与幂等元数据初始化。',
    keyPoints: [
      'workspaceSlug 仅允许小写字母、数字、连字符与下划线（`/^[a-z0-9][a-z0-9_-]{1,47}$/`），从源头消灭特殊字符。',
      '所有自主创建的工作区强制落在隔离根 `jimubotsData/workspaces/<slug>/` 下，严禁越界。',
      '自动生成 `.jimubots-workspace.json` 清单，记录创建 Bot、用途与允许写入边界。',
    ],
    challenge:
      '把「工作区标识」改成 `../system` 或 `UPPER CASE` 测试正则拒绝，再改成 `sales-weekly-2026` 看正常建区回执！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'workspaceSlug',
        label: '工作区标识 (slug)',
        type: 'text',
        defaultValue: 'sales-weekly-2026',
      },
      {
        key: 'ownerBot',
        label: '发起创建的 Bot',
        type: 'text',
        defaultValue: '萧和大管家',
      },
      {
        key: 'template',
        label: '初始化模板',
        type: 'select',
        defaultValue: 'research-notes',
        options: ['research-notes', 'code-sandbox', 'report-draft'],
      },
    ],
    files: [
      {
        name: 'WorkspaceSandbox.ts',
        role: 'create_workspace 命名规则与沙箱路径核验',
        code: `// WorkspaceSandbox.ts — Bot 自主建区沙箱核心校验
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/u;
const SANDBOX_ROOT = 'jimubotsData/workspaces';

export function createWorkspace(input) {
  const slug = String(input.slug || '').trim();
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false,
      error: '非法工作区名：仅允许 2~48 位小写字母、数字、- 或 _（禁止路径符号）',
    };
  }

  const sandboxPath = SANDBOX_ROOT + '/' + slug;
  const manifest = {
    slug,
    sandboxPath,
    ownerBot: input.ownerBot,
    template: input.template,
    writable: true,
    createdFiles: ['README.md', '.jimubots-workspace.json'],
  };

  return { ok: true, manifest };
}`,
      },
      {
        name: 'run.ts',
        role: '调用 create_workspace 工具并观察沙箱边界',
        code: `// run.ts — 演练 Bot 调用 create_workspace 建区
import { createWorkspace } from './WorkspaceSandbox.ts';

const result = createWorkspace({
  slug: String(params.workspaceSlug),
  ownerBot: String(params.ownerBot),
  template: String(params.template),
});

watch('workspaceResult', result);

if (!result.ok) {
  console.warn('建区被沙箱拦截:', result.error);
}
if (result.ok) {
  console.log('工作区创建成功:', result.manifest.sandboxPath);
  console.log('自动初始化文件:', result.manifest.createdFiles.join(', '));
  assert(
    result.manifest.sandboxPath.startsWith('jimubotsData/workspaces/'),
    '工作区必须严格位于隔离沙箱根下',
  );
}`,
      },
    ],
    quiz: {
      question: '为什么 `create_workspace` 要对工作区名称强制校验 `^[a-z0-9][a-z0-9_-]{1,47}$`？',
      options: [
        '因为操作系统不支持中文文件夹名',
        '从入口彻底杜绝 `..`、斜杠、空格与命令注入字符，确保新建目录恒定落在隔离沙箱根下',
        '为了缩短 URL 长度节省带宽',
        '方便按字母表给老板排序',
      ],
      correctIndex: 1,
      explanation:
        '严格字符白名单让任何路径穿越字符（`/`、`\`、`..`）或 Shell 元字符在第一毫秒就被挡在门外，从根上守住沙箱边界。',
    },
  },
  {
    id: 'lesson-07-ctlist-auction',
    order: 7,
    chapter: '五、协作与上下文优化',
    title: '07. CTList 多视角块与 5 秒抢标公平票选状态机',
    subtitle: '多个 AI 同时想领同一个任务时，如何公平选出最合适的执行者',
    goal: '跑通 CTList 清单任务的 5 秒抢标窗口（bidding → voting → decided）与禁投自己一票的公平计票规则。',
    keyPoints: [
      '首条 AI 申标触发 `bidding` 状态并开启 5000ms 抢标窗口，所有感兴趣的 AI 提交技能与方案。',
      '窗口结束后进入 `voting` 阶段：各 AI 评阅方案并投票，规则禁止把票投给自己（防自吹刷票）。',
      '得票最高者胜出进入 `decided` 并获得租约锁（claim），平票时按先到先得时间顺序裁决。',
    ],
    challenge:
      '切换「Codex 投票目标」为自己（`codex`）看系统如何剔除自投票，再改成 `claude` 观察胜出者翻转！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'codexVoteTarget',
        label: 'Codex 把票投给谁',
        type: 'select',
        defaultValue: 'gemini',
        options: ['gemini', 'claude', 'codex'],
        hint: '选 codex 会触发禁止自投过滤',
      },
      {
        key: 'elapsedMs',
        label: '距离首标已过去（毫秒）',
        type: 'number',
        defaultValue: 5200,
        hint: '< 5000 仍在抢标期',
      },
    ],
    files: [
      {
        name: 'AuctionMachine.ts',
        role: '5 秒抢标与禁自投公平票选状态机',
        code: `// AuctionMachine.ts — CTList 多 AI 5 秒抢标与公平票选协议
export function evaluateAuction(input) {
  const bidWindowMs = 5000;
  if (input.elapsedMs < bidWindowMs) {
    return {
      status: 'bidding',
      remainingMs: bidWindowMs - input.elapsedMs,
      validVotes: [],
      rejectedSelfVotes: [],
      winner: null,
    };
  }

  const bidAgentSet = new Set(input.bids.map((b) => b.agent));
  const tally = {};
  for (const bid of input.bids) {
    tally[bid.agent] = 0;
  }

  const validVotes = [];
  const rejectedSelfVotes = [];

  for (const vote of input.votes) {
    if (vote.voter === vote.targetAgent) {
      rejectedSelfVotes.push(vote.voter + ' -> ' + vote.targetAgent + ' (禁止自投)');
      continue;
    }
    if (!bidAgentSet.has(vote.targetAgent)) continue;
    tally[vote.targetAgent] += 1;
    validVotes.push(vote.voter + ' -> ' + vote.targetAgent);
  }

  let winner = input.bids[0].agent;
  let bestScore = -1;
  for (const bid of input.bids) {
    const score = tally[bid.agent];
    if (score > bestScore) {
      bestScore = score;
      winner = bid.agent;
    }
  }

  return {
    status: 'decided',
    remainingMs: 0,
    tally,
    validVotes,
    rejectedSelfVotes,
    winner,
  };
}`,
      },
      {
        name: 'run.ts',
        role: '模拟三方 AI 申标与投票结算',
        code: `// run.ts — 模拟 gemini / claude / codex 三方抢标与公平票选
import { evaluateAuction } from './AuctionMachine.ts';

const bids = [
  { agent: 'gemini', plan: '全栈前端 + SVG 交互画布', submittedAt: 100 },
  { agent: 'claude', plan: '后端 Drizzle Schema 与迁移脚本', submittedAt: 220 },
  { agent: 'codex', plan: '规则单测与安全红军覆盖', submittedAt: 350 },
];

const votes = [
  { voter: 'gemini', targetAgent: 'claude' },
  { voter: 'claude', targetAgent: 'gemini' },
  { voter: 'codex', targetAgent: String(params.codexVoteTarget) },
];

const outcome = evaluateAuction({
  elapsedMs: Number(params.elapsedMs),
  bids,
  votes,
});

watch('auctionStatus', outcome.status);
watch('voteTally', outcome.tally || {});
watch('validVotes', outcome.validVotes);
watch('rejectedSelfVotes', outcome.rejectedSelfVotes);
watch('winner', outcome.winner || '等待抢标窗口结束');

console.log('竞标阶段:', outcome.status);
if (outcome.rejectedSelfVotes.length > 0) {
  console.warn('已拦截违规自投票:', outcome.rejectedSelfVotes.join('; '));
}
console.log('最终胜出者:', outcome.winner || '(尚在 5 秒抢标窗口中)');`,
      },
    ],
    quiz: {
      question: '在 CTList 的 5 秒抢标公平票选状态机中，如果某个 AI 试图把票投给自己会怎样？',
      options: [
        '算作 1 票有效票',
        '该自投票被判无效并过滤，只统计其他参与者的互评有效票',
        '立刻取消该 AI 的全部历史任务',
        '系统重新开启 50 秒窗口',
      ],
      correctIndex: 1,
      explanation:
        '公平票选规则明确禁止 AI 投自己一票，自投票会被直接过滤，确保真正方案最优、获同伴认可的 AI 赢得任务执行权。',
    },
  },
  {
    id: 'lesson-08-context-cache',
    order: 8,
    chapter: '五、协作与上下文优化',
    title: '08. 80% 窗口压缩与 MD5 前缀缓存指纹',
    subtitle: '长对话既不爆窗、又能持续命中大模型前缀缓存（KV Cache）的秘诀',
    goal: '实现 80% 上下文警戒线自动摘要压缩，并直观观察「动态时间戳放到系统提示词头部」如何破坏前缀缓存。',
    keyPoints: [
      '当累计 Token 达到模型窗口的 80% 阈值，触发增量摘要压缩，保留最近 N 轮原文并折叠早期历史。',
      '大模型前缀缓存（Prefix Cache）要求「稳定前缀（System + 排序后的 Tools）」逐字节不变。',
      '绝不要把每轮都在变的当前时间、随机 ID 放进系统提示词前缀，应放在末尾用户消息区！',
    ],
    challenge:
      '勾选「把动态时间戳放进系统前缀」观察两轮请求的指纹瞬间失效（CACHE MISS），取消勾选立刻恢复 CACHE HIT！',
    entryFile: 'run.ts',
    paramsSchema: [
      {
        key: 'contextWindowTokens',
        label: '模型窗口上限 (Tokens)',
        type: 'number',
        defaultValue: 10000,
      },
      {
        key: 'usedTokens',
        label: '当前历史已用 (Tokens)',
        type: 'number',
        defaultValue: 8400,
        hint: '≥ 80% 将触发自动压缩',
      },
      {
        key: 'putDynamicTimeInPrefix',
        label: '反例：把动态时间写进系统前缀',
        type: 'boolean',
        defaultValue: false,
      },
    ],
    files: [
      {
        name: 'ContextCompactor.ts',
        role: '80% 阈值压缩决策与确定性前缀指纹器',
        code: `// ContextCompactor.ts — 80% 窗口压缩与前缀缓存指纹
export function computePrefixHash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  const partA = (h1 >>> 0).toString(16).padStart(8, '0');
  const partB = (h2 >>> 0).toString(16).padStart(8, '0');
  return 'md5sim_' + partA + partB;
}

export function planCompaction(usedTokens, windowTokens) {
  const ratio = usedTokens / windowTokens;
  const threshold = 0.8;
  const shouldCompact = ratio >= threshold;
  const compactedTokens = shouldCompact ? Math.round(usedTokens * 0.42) : usedTokens;
  return {
    usagePercent: Math.round(ratio * 100) + '%',
    thresholdPercent: '80%',
    shouldCompact,
    beforeTokens: usedTokens,
    afterTokens: compactedTokens,
    savedTokens: usedTokens - compactedTokens,
  };
}`,
      },
      {
        name: 'run.ts',
        role: '对比连续两轮对话的缓存命中与压缩收益',
        code: `// run.ts — 演练 80% 窗口压缩 + 连续两轮前缀缓存对比
import { computePrefixHash, planCompaction } from './ContextCompactor.ts';

const compaction = planCompaction(
  Number(params.usedTokens),
  Number(params.contextWindowTokens),
);

const stableBase = 'SYSTEM: 你是萧和大管家 | TOOLS: create_workspace,exec,read_file';
const pollutePrefix = Boolean(params.putDynamicTimeInPrefix);

const turn1Prefix = pollutePrefix ? stableBase + ' | NOW=10:01:02' : stableBase;
const turn2Prefix = pollutePrefix ? stableBase + ' | NOW=10:01:45' : stableBase;

const hashTurn1 = computePrefixHash(turn1Prefix);
const hashTurn2 = computePrefixHash(turn2Prefix);
const cacheHit = hashTurn1 === hashTurn2;

watch('compactionReport', compaction);
watch('turn1Fingerprint', hashTurn1);
watch('turn2Fingerprint', hashTurn2);
watch('prefixCacheStatus', cacheHit ? 'CACHE HIT (省 70%+ 费用与延迟)' : 'CACHE MISS (前缀被动态时间破坏!)');

console.log('窗口使用率:', compaction.usagePercent, '-> 触发压缩:', compaction.shouldCompact);
console.log('压缩节省 Tokens:', compaction.savedTokens);
console.log('第 1 轮指纹:', hashTurn1);
console.log('第 2 轮指纹:', hashTurn2);
console.log('缓存状态:', cacheHit ? 'HIT' : 'MISS');`,
      },
    ],
    quiz: {
      question: '为了最大化命中大模型前缀缓存（KV Prefix Cache），以下哪项做法最正确？',
      options: [
        '每轮对话都在系统提示词第一行写入精确到秒的当前时间',
        '每次随机打乱工具列表顺序防止模型过拟合',
        '保持系统提示词稳定、工具列表按字典序确定排序，把动态时间放到末尾用户消息区',
        '每轮对话清空全部历史上下文重新开始',
      ],
      correctIndex: 2,
      explanation:
        '前缀缓存依赖请求开头逐字节一致；稳定系统前缀 + 确定性排序工具表可让连续多轮稳定命中缓存，大幅降低首字延迟与 Token 费用。',
    },
  },
];

/** 主控制台共享鉴权令牌的 localStorage 键名。 */
export const WEB_TOKEN_STORAGE_KEY = 'jimubots.web.token';

/**
 * 从同源浏览器 localStorage 读取已登录主控制台的鉴权令牌（异常或无值静默兜底空串）。
 * @returns 已保存的 Bearer 令牌或空串。
 */
export function loadSavedWebToken(): string {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return '';

    return (window.localStorage.getItem(WEB_TOKEN_STORAGE_KEY) ?? '').trim();
  } catch {
    return '';
  }
}
