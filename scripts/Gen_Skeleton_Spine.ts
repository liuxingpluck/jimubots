/**
 * JimuBots 骨架竖图源码实时扫描器（纯开发/构建期工具，严禁在 src/ 运行时导入）：
 * 扫描 4 个核心骨架文件（Main / Resources / Tools / Sessions）的函数区间与事件发射行号，
 * 以及 src/plugins 目录下全部真实 ctx.on(...) 与 internal/dispatch 订阅位置，
 * 生成零漂移、符合前端 ESLint 规范的静态快照 web/SkeletonSpineGenerated.ts。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 核心骨架文件唯一标识。 */
export type SkeletonFileId = 'main' | 'resources' | 'tools' | 'sessions';

/** 骨架发射的 9 个核心事件名称联合类型。 */
export type SkeletonEventName =
  | 'http/register'
  | 'ready'
  | 'config/reloaded'
  | 'session/before-model'
  | 'session/after-model'
  | 'session/before-tool'
  | 'session/after-tool'
  | 'session/new-message'
  | 'session/change';

/** 事件派发模式（串行可拦截关口 vs 异步不可拦截通知）。 */
export type SkeletonEventDispatchKind = 'serial' | 'emit';

/** 插件分层标识。 */
export type SkeletonPluginTier = 'canonical' | 'extension' | 'test';

/** 单个函数或入口区块的扫描元数据。 */
export interface ScannedFunctionEntry {
  readonly id: string;
  readonly fileId: SkeletonFileId;
  readonly className?: string;
  readonly signature: string;
  readonly displayName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly summary: string;
  readonly isEntryStart?: boolean;
  readonly steps?: ReadonlyArray<{
    readonly label: string;
    readonly lineRange: string;
    readonly detail: string;
  }>;
  readonly emittedEvents: ReadonlyArray<{
    readonly eventName: SkeletonEventName;
    readonly dispatchKind: SkeletonEventDispatchKind;
    readonly line: number;
  }>;
}

/** 单个核心骨架文件的扫描快照。 */
export interface ScannedSkeletonFile {
  readonly id: SkeletonFileId;
  readonly relPath: string;
  readonly title: string;
  readonly subtitle: string;
  readonly serviceBadge: string;
  readonly totalLines: number;
  readonly pureCodeLines: number;
  readonly functions: readonly ScannedFunctionEntry[];
}

/** 单个插件文件中的真实事件监听记录。 */
export interface ScannedPluginListener {
  readonly pluginName: string;
  readonly pluginTier: SkeletonPluginTier;
  readonly fileRelPath: string;
  readonly fileShortName: string;
  readonly eventName: SkeletonEventName;
  readonly line: number;
  readonly prepend: boolean;
  readonly roleSummary: string;
}

/** 经 Cordis internal/dispatch 旁路监听全部事件的插件观测记录。 */
export interface ScannedDispatchObserver {
  readonly pluginName: string;
  readonly fileRelPath: string;
  readonly fileShortName: string;
  readonly line: number;
  readonly roleSummary: string;
}

/** 单个核心骨架事件的发射源与订阅全貌。 */
export interface ScannedSkeletonEvent {
  readonly name: SkeletonEventName;
  readonly section: 'lifecycle' | 'session';
  readonly dispatchKind: SkeletonEventDispatchKind;
  readonly gateLabel: string;
  readonly emitterFileId: SkeletonFileId;
  readonly emitterFunctionId: string;
  readonly emitterFileRelPath: string;
  readonly emitLine: number;
  readonly summary: string;
  readonly listeners: readonly ScannedPluginListener[];
  readonly dispatchObservers: readonly ScannedDispatchObserver[];
}

/** 全量骨架竖图扫描结果快照。 */
export interface SkeletonSpineSnapshot {
  readonly schemaVersion: number;
  readonly totalPureCodeLines: number;
  readonly totalRawLines: number;
  readonly files: readonly ScannedSkeletonFile[];
  readonly events: readonly ScannedSkeletonEvent[];
}

/** 内部函数锚点规格定义。 */
interface FunctionAnchorSpec {
  readonly id: string;
  readonly className?: string;
  readonly signature: string;
  readonly displayName: string;
  readonly anchor: string;
  readonly summary: string;
  readonly isEntryStart?: boolean;
  readonly emittedEventNames?: readonly SkeletonEventName[];
}

/** 内部事件规格定义。 */
interface EventSpec {
  readonly name: SkeletonEventName;
  readonly section: 'lifecycle' | 'session';
  readonly dispatchKind: SkeletonEventDispatchKind;
  readonly gateLabel: string;
  readonly emitterFileId: SkeletonFileId;
  readonly emitterFunctionId: string;
  readonly emitterFileRelPath: string;
  readonly emitPattern: RegExp;
  readonly summary: string;
  readonly includeTraceObserver: boolean;
  readonly includeWebApiObserver: boolean;
}

/** 仓库根目录路径（相对当前脚本推导）。 */
const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认快照输出目标路径。 */
const GENERATED_OUTPUT_REL_PATH = 'web/SkeletonSpineGenerated.ts';

/** 9 个核心事件名称白名单集合。 */
const CORE_EVENT_SET = new Set<string>([
  'http/register',
  'ready',
  'config/reloaded',
  'session/before-model',
  'session/after-model',
  'session/before-tool',
  'session/after-tool',
  'session/new-message',
  'session/change',
]);

/** 插件目录名到层级的查表。 */
const PLUGIN_TIER_MAP: Readonly<Record<string, SkeletonPluginTier>> = {
  db: 'canonical',
  auth: 'canonical',
  'security-gate': 'canonical',
  programs: 'canonical',
  'runtime-tools': 'canonical',
  trace: 'canonical',
  memory: 'canonical',
  ctlist: 'canonical',
  'agent-core': 'canonical',
  collab: 'canonical',
  feishu: 'canonical',
  'web-api': 'canonical',
  'jev-decision': 'extension',
  'peer-node': 'extension',
  playground: 'extension',
  'mock-echo': 'test',
};

/** 已知插件文件与事件对应的精炼中文职责说明表（兜底规则自动补全未列项）。 */
const LISTENER_ROLE_MAP: Readonly<Record<string, string>> = {
  'agent-core/Bots.ts|config/reloaded': '热同步机器人列表、默认模型与人设配置',
  'agent-core/Bots.ts|session/before-model': '前置注入基因提示词、活跃消息窗口与访客隔离护栏',
  'agent-core/Bots.ts|session/after-model': '拦截访客工具调用并校验对话思考强度上限',
  'agent-core/Bots.ts|session/before-tool': '按访客与轮次工具策略阻断越权工具调用',
  'agent-core/ContextFit.ts|session/before-model': '前置排序工具清单并执行稳定前缀裁剪与去重',
  'agent-core/ModelPi.ts|config/reloaded': '热刷新模型供应商凭证与可用模型路由表',
  'agent-core/ModelPi.ts|session/before-model': '调用底层大模型 API 生成回答并填入 req.answer',
  'agent-core/SessionQueue.ts|ready': '启动会话串行队列并恢复未完成排队任务',
  'agent-core/SessionQueue.ts|session/before-tool': '在结果整理轮次禁止再次派发子会话以防死循环',
  'agent-core/SubSessions.ts|ready': '注册子会话派发工具并挂载已有 HTTP 实例',
  'agent-core/SubSessions.ts|http/register': '挂载子会话派发、状态查询与取消路由',
  'agent-core/Genes.ts|ready': '注册按需读取技能基因文档的 load_skill 工具',
  'auth/index.ts|http/register': '挂载账号登录、改密、登出与成员管理路由',
  'collab/FastDecision.ts|http/register': '挂载极速决策状态查询与协同控制路由',
  'collab/Personas.ts|http/register': '挂载角色模板读取与编辑 API 路由',
  'collab/Relay.ts|http/register': '挂载外部 AI 协同中继轮询与回信接口',
  'collab/Relay.ts|ready': '初始化外部协同中继轮询与接管状态机',
  'collab/Relay.ts|config/reloaded': '热同步外部协同节点白名单与中继参数',
  'collab/Swarm.ts|http/register': '挂载蜂群协作任务与拓扑观测接口',
  'collab/Swarm.ts|ready': '注册蜂群编排工具并恢复在途协作槽位',
  'collab/Swarm.ts|session/before-model': '向蜂群成员会话注入协同任务与上下文提示',
  'collab/Swarm.ts|session/change': '监听成员会话终态并推进蜂群汇总流转',
  'ctlist/Checklist.ts|http/register': '挂载工作清单静态页面与条目增删改查接口',
  'ctlist/ChecklistTools.ts|ready': '向工具骨架注册工作清单读写与推进工具',
  'ctlist/Tasks.ts|http/register': '挂载任务池与待拍板决策中心路由',
  'ctlist/Tasks.ts|ready': '注册任务管理工具并初始化任务调度状态',
  'feishu/index.ts|http/register': '挂载飞书事件回调、卡片交互与管理路由',
  'feishu/index.ts|ready': '建立飞书长连接/事件接收通道并准备收发消息',
  'feishu/index.ts|config/reloaded': '热重载飞书应用凭证、群策略与机器人绑定',
  'jev-decision/index.ts|http/register': '挂载 JEV 决策观测与策略调节路由',
  'memory/index.ts|config/reloaded': '热刷新记忆检索引擎与外置记忆连接配置',
  'memory/index.ts|http/register': '挂载记忆检索、写入与状态诊断接口',
  'mock-echo/index.ts|ready': '测试辅助：记录 ready 启动时序轨迹',
  'mock-echo/index.ts|session/before-model': '测试辅助：模拟模型返回固定文本或工具调用',
  'mock-echo/index.ts|session/after-model': '测试辅助：验证关口二改写或喊停行为',
  'mock-echo/index.ts|session/before-tool': '测试辅助：验证关口三 deny 拒执与 stop 喊停',
  'mock-echo/index.ts|session/after-tool': '测试辅助：验证关口四改写工具结果或喊停',
  'peer-node/index.ts|http/register': '挂载多机友机节点邀请、配对与互联 API',
  'peer-node/index.ts|ready': '拉起远端友机节点心跳探测与连接维护',
  'peer-node/index.ts|config/reloaded': '热同步远端友机节点配置与令牌信息',
  'playground/index.ts|http/register': '挂载插件诊断与载荷联调观测路由',
  'programs/index.ts|http/register': '挂载外部托管程序启停与日志查询路由',
  'programs/index.ts|ready': '按配置拉起自启托管程序并开启健康探活',
  'programs/index.ts|config/reloaded': '热同步托管程序清单并平滑收敛运行状态',
  'runtime-tools/index.ts|http/register': '挂载视觉识图与运行时工具辅助路由',
  'runtime-tools/Workspaces.ts|config/reloaded': '热刷新授权工作区目录白名单配置',
  'runtime-tools/Workspaces.ts|ready': '注册授权工作区文件与目录读写工具',
  'runtime-tools/Workspaces.ts|http/register': '挂载授权工作区浏览、上传与管理路由',
  'security-gate/Approval.ts|http/register': '挂载人工审批待办列表、拍板与模式配置路由',
  'trace/index.ts|config/reloaded': '热切换全链路事件记录模式与采样策略',
  'trace/index.ts|http/register': '挂载事件轨迹查询与架构运行快照接口',
  'trace/index.ts|ready': '完成启动阶段轨迹建档并启动定时清理',
  'web-api/index.ts|http/register': '挂载主控制台静态资源、对话、设置与 SSE 路由',
  'web-api/index.ts|config/reloaded': '热更新 HTTP 鉴权令牌与远端访问策略',
  'web-api/index.ts|session/change': '向订阅前端的 SSE 流实时推送会话状态变化',
  'web-api/Notify.ts|ready': '按需注册桌面系统通知工具',
};

/** 4 个核心骨架文件的函数锚点与中文说明清单。 */
const FILE_SPECS: ReadonlyArray<{
  readonly id: SkeletonFileId;
  readonly relPath: string;
  readonly title: string;
  readonly subtitle: string;
  readonly serviceBadge: string;
  readonly functions: readonly FunctionAnchorSpec[];
}> = [
  {
    id: 'main',
    relPath: 'src/Main.ts',
    title: 'src/Main.ts',
    subtitle: '主装配入口与 CLI 生命周期中轴',
    serviceBadge: '入口中轴 · 装配总控',
    functions: [
      {
        id: 'main:createApp',
        signature: 'export async function createApp(appOptions)',
        displayName: 'createApp',
        anchor: 'export async function createApp(',
        summary: '按固定顺序挂载 3 大骨架服务、拓扑挂载全部插件、按需启动 HTTP 并广播 ready。',
        emittedEventNames: ['http/register', 'ready'],
      },
      {
        id: 'main:close',
        signature: 'async close(): Promise<void>',
        displayName: 'close',
        anchor: 'async close(): Promise<void>',
        summary: 'JimuApp 优雅关停句柄：先关闭 Fastify HTTP 服务，再销毁 Cordis 容器释放插件资源。',
      },
      {
        id: 'main:runMain',
        signature: 'export async function runMain(argv, runtimeOptions)',
        displayName: 'runMain',
        anchor: 'export async function runMain(',
        summary: '解析 CLI 子命令（version / db-migrate / serve），校验参数后调用 createApp 启动并阻塞等待退出信号。',
      },
      {
        id: 'main:isMainEntry',
        signature: 'if (isMainEntry) { runMain(process.argv.slice(2)) }',
        displayName: 'isMainEntry 入口判断',
        anchor: 'const isMainEntry =',
        summary: '直接运行进程时的第一行入口：检测 import.meta.main，将命令行参数交给 runMain 并兜底退出码。',
        isEntryStart: true,
      },
    ],
  },
  {
    id: 'resources',
    relPath: 'src/Resources.ts',
    title: 'src/Resources.ts',
    subtitle: '配置解析校验、热重载与安全目录骨架',
    serviceBadge: 'Cordis Service: resources',
    functions: [
      {
        id: 'resources:constructor',
        className: 'Resources',
        signature: 'constructor(ctx, resourcesOptions)',
        displayName: 'Resources.constructor',
        anchor: 'constructor(ctx: cordis.Context, resourcesOptions: ResourcesConfig)',
        summary: '解析数据根目录绝对路径，按「内联 YAML → 磁盘 config.yaml → 默认本机配置」优先级一次性校验加载。',
      },
      {
        id: 'resources:reloadConfig',
        className: 'Resources',
        signature: 'reloadConfig(): JimuConfig',
        displayName: 'reloadConfig',
        anchor: 'reloadConfig(): checks.JimuConfig',
        summary: '安全重读磁盘 config.yaml，校验结构与供应商密钥防劫持规则，合并后调用 applyConfig 生效。',
      },
      {
        id: 'resources:applyConfig',
        className: 'Resources',
        signature: 'applyConfig(nextConfig): void',
        displayName: 'applyConfig',
        anchor: 'applyConfig(nextConfig: checks.JimuConfig)',
        summary: '先替换内存配置快照 this.config，再异步广播 config/reloaded 通知各插件热刷新。',
        emittedEventNames: ['config/reloaded'],
      },
      {
        id: 'resources:getRuntimeDir',
        className: 'Resources',
        signature: 'getRuntimeDir(subDir): string',
        displayName: 'getRuntimeDir',
        anchor: 'getRuntimeDir(subDir: string)',
        summary: '拦截空串、盘符、绝对路径与 .. 目录穿越，按需创建并返回数据目录下的安全运行子目录。',
      },
    ],
  },
  {
    id: 'tools',
    relPath: 'src/Tools.ts',
    title: 'src/Tools.ts',
    subtitle: '工具注册表、权限过滤与关口三执行器',
    serviceBadge: 'Cordis Service: tools',
    functions: [
      {
        id: 'tools:constructor',
        className: 'Tools',
        signature: 'constructor(ctx)',
        displayName: 'Tools.constructor',
        anchor: 'constructor(ctx: cordis.Context)',
        summary: '向 Cordis 容器注册 ctx.tools 服务并初始化工具定义登记表 toolSpecs。',
      },
      {
        id: 'tools:register',
        className: 'Tools',
        signature: 'register(toolSpec): void',
        displayName: 'register',
        anchor: 'register(toolSpec: ToolSpec)',
        summary: '登记工具并绑定插件 ctx.effect 生命周期，禁止同名静默覆盖，插件卸载时自动注销支持热插拔。',
      },
      {
        id: 'tools:listForKind',
        className: 'Tools',
        signature: 'listForKind(sessionKind): ToolSummary[]',
        displayName: 'listForKind',
        anchor: 'listForKind(sessionKind: string)',
        summary: '按会话类型（如 front / work）过滤可用工具清单，组装名称、说明与参数 Schema 透传给模型。',
      },
      {
        id: 'tools:execute',
        className: 'Tools',
        signature: 'async execute(toolCall, session, abortSignal)',
        displayName: 'execute',
        anchor: 'async execute(toolCall: ToolCall',
        summary: '先经关口三 session/before-tool 串行审查（可 deny 拒执或 stop 喊停），再验权验参并安全执行工具。',
        emittedEventNames: ['session/before-tool'],
      },
    ],
  },
  {
    id: 'sessions',
    relPath: 'src/Sessions.ts',
    title: 'src/Sessions.ts',
    subtitle: '单场会话状态机、推理主循环与 LRU 会话池',
    serviceBadge: 'Cordis Service: sessions',
    functions: [
      {
        id: 'sessions:Session.constructor',
        className: 'Session',
        signature: 'constructor(ctx, row)',
        displayName: 'Session.constructor',
        anchor: 'constructor(ctx: cordis.Context, row: SessionRow)',
        summary: '构造单场会话实例，绑定 Cordis 上下文与初始/恢复的会话状态行 row。',
      },
      {
        id: 'sessions:Session.send',
        className: 'Session',
        signature: 'send(text): void',
        displayName: 'send',
        anchor: 'send(text: string): void',
        summary: '追加一条用户输入消息到会话历史，内部调用 append 广播 session/new-message 通知。',
      },
      {
        id: 'sessions:Session.stop',
        className: 'Session',
        signature: 'stop(reason): void',
        displayName: 'stop',
        anchor: 'stop(reason: string): void',
        summary: '立即中止进行中的模型或工具 AbortSignal，记录停止原因并切态为 stopped。',
      },
      {
        id: 'sessions:Session.getMeta',
        className: 'Session',
        signature: 'getMeta<T>(key): T | undefined',
        displayName: 'getMeta',
        anchor: 'getMeta<T = unknown>(key: string)',
        summary: '仅读取 session.row.meta 自身属性，避免原型链命中，供插件安全读取扩展字段。',
      },
      {
        id: 'sessions:Session.setMeta',
        className: 'Session',
        signature: 'setMeta(key, value): void',
        displayName: 'setMeta',
        anchor: 'setMeta(key: string, value: unknown)',
        summary: '拦截 __proto__ / constructor / prototype 保留键防污染，写入随会话持久化的扩展元数据。',
      },
      {
        id: 'sessions:Session.run',
        className: 'Session',
        signature: 'async run(): Promise<SessionRow>',
        displayName: 'run',
        anchor: 'async run(): Promise<SessionRow>',
        summary: '幂等防重入，切态 running 后循环推进 runOneStep（安全上限 9999 步），任何异常必收敛为 failed。',
      },
      {
        id: 'sessions:Session.runOneStep',
        className: 'Session',
        signature: 'private async runOneStep(abortSignal)',
        displayName: 'runOneStep',
        anchor: 'private async runOneStep(',
        summary: '单步推理核心：拉取工具表 → 过关口一 before-model → 过关口二 after-model → 无工具则 done，否则调工具。',
        emittedEventNames: ['session/before-model', 'session/after-model'],
      },
      {
        id: 'sessions:Session.executeToolCalls',
        className: 'Session',
        signature: 'private async executeToolCalls(toolCalls, abortSignal)',
        displayName: 'executeToolCalls',
        anchor: 'private async executeToolCalls(',
        summary: '逐个调 ctx.tools.execute（含关口三）→ 过关口四 after-tool 审查结果 → 入历史；若 stop 则立即喊停。',
        emittedEventNames: ['session/after-tool'],
      },
      {
        id: 'sessions:Session.append',
        className: 'Session',
        signature: 'private append(newMessage): void',
        displayName: 'append',
        anchor: 'private append(newMessage: SessionMessage)',
        summary: '将消息推入内存历史 this.messages，并广播不可拦截的 session/new-message 通知事件。',
        emittedEventNames: ['session/new-message'],
      },
      {
        id: 'sessions:Session.transition',
        className: 'Session',
        signature: 'private transition(nextState): void',
        displayName: 'transition',
        anchor: 'private transition(nextState: SessionState)',
        summary: '状态实际变化时更新 row.state 并广播 session/change 通知（同状态幂等跳过）。',
        emittedEventNames: ['session/change'],
      },
      {
        id: 'sessions:Sessions.constructor',
        className: 'Sessions',
        signature: 'constructor(ctx, sessionsOptions?)',
        displayName: 'Sessions.constructor',
        anchor: 'constructor(ctx: cordis.Context, sessionsOptions?:',
        summary: '声明前置强依赖 inject = [tools]，注册 ctx.sessions 服务并设定 LRU 内存会话缓存上限。',
      },
      {
        id: 'sessions:Sessions.create',
        className: 'Sessions',
        signature: 'create(createOptions?): Session',
        displayName: 'create',
        anchor: 'create(createOptions?: CreateSessionOptions)',
        summary: '创建或复用内存会话实例（支持数据库历史种子回填），刷新 LRU 顺序并淘汰最旧空闲会话。',
      },
      {
        id: 'sessions:Sessions.get',
        className: 'Sessions',
        signature: 'get(sessionId): Session | undefined',
        displayName: 'get',
        anchor: 'get(sessionId: string)',
        summary: '按会话 ID 查询内存缓存中的会话实例，命中时将其移至 LRU 末尾刷新活跃度。',
      },
      {
        id: 'sessions:Sessions.evict',
        className: 'Sessions',
        signature: 'evict(sessionId): boolean',
        displayName: 'evict',
        anchor: 'evict(sessionId: string)',
        summary: '手动逐出指定空闲会话缓存；对 running 运行中会话严格保护，禁止强行淘汰。',
      },
      {
        id: 'sessions:Sessions.list',
        className: 'Sessions',
        signature: 'list(): SessionRow[]',
        displayName: 'list',
        anchor: 'list(): SessionRow[]',
        summary: '列出当前内存缓存中全部会话的状态行快照（按 LRU 活跃顺序排列）。',
      },
    ],
  },
];

/** 9 个核心事件的发射锚点与中文说明规格。 */
const EVENT_SPECS: readonly EventSpec[] = [
  {
    name: 'http/register',
    section: 'lifecycle',
    dispatchKind: 'serial',
    gateLabel: 'ctx.serial · 路由挂载',
    emitterFileId: 'main',
    emitterFunctionId: 'main:createApp',
    emitterFileRelPath: 'src/Main.ts',
    emitPattern: /ctx\.serial\(\s*'http\/register'/u,
    summary: 'HTTP 服务启动前串行触发，各插件按顺序向 Fastify 实例注册业务 API 与静态页面路由。',
    includeTraceObserver: false,
    includeWebApiObserver: false,
  },
  {
    name: 'ready',
    section: 'lifecycle',
    dispatchKind: 'emit',
    gateLabel: 'ctx.emit · 开工通知',
    emitterFileId: 'main',
    emitterFunctionId: 'main:createApp',
    emitterFileRelPath: 'src/Main.ts',
    emitPattern: /ctx\.emit\(\s*'ready'/u,
    summary: '3 大核心骨架、全部插件与 HTTP 就绪后异步广播，触发工具注册、飞书连接、队列恢复与后台巡检。',
    includeTraceObserver: false,
    includeWebApiObserver: false,
  },
  {
    name: 'config/reloaded',
    section: 'lifecycle',
    dispatchKind: 'emit',
    gateLabel: 'ctx.emit · 热重载通知',
    emitterFileId: 'resources',
    emitterFunctionId: 'resources:applyConfig',
    emitterFileRelPath: 'src/Resources.ts',
    emitPattern: /ctx\.emit\(\s*'config\/reloaded'/u,
    summary: 'config.yaml 重读校验通过并替换内存快照后异步广播，通知插件无重启同步最新配置与令牌。',
    includeTraceObserver: false,
    includeWebApiObserver: false,
  },
  {
    name: 'session/before-model',
    section: 'session',
    dispatchKind: 'serial',
    gateLabel: 'ctx.serial · 关口一',
    emitterFileId: 'sessions',
    emitterFunctionId: 'sessions:Session.runOneStep',
    emitterFileRelPath: 'src/Sessions.ts',
    emitPattern: /ctx\.serial\(\s*'session\/before-model'/u,
    summary: '调用模型前串行拦门：前置插件注入基因提示词与稳定前缀裁剪，模型插件填充 answer，任意插件可写 stop 喊停。',
    includeTraceObserver: true,
    includeWebApiObserver: true,
  },
  {
    name: 'session/after-model',
    section: 'session',
    dispatchKind: 'serial',
    gateLabel: 'ctx.serial · 关口二',
    emitterFileId: 'sessions',
    emitterFunctionId: 'sessions:Session.runOneStep',
    emitterFileRelPath: 'src/Sessions.ts',
    emitPattern: /ctx\.serial\(\s*'session\/after-model'/u,
    summary: '模型返回后串行审查：可过滤越权工具调用、修正回复正文或写入 stop 中止本轮会话。',
    includeTraceObserver: true,
    includeWebApiObserver: true,
  },
  {
    name: 'session/before-tool',
    section: 'session',
    dispatchKind: 'serial',
    gateLabel: 'ctx.serial · 关口三',
    emitterFileId: 'tools',
    emitterFunctionId: 'tools:execute',
    emitterFileRelPath: 'src/Tools.ts',
    emitPattern: /ctx\.serial\(\s*'session\/before-tool'/u,
    summary: '执行单个工具前串行拦门：写入 deny 仅拒执本次工具，写入 stop 立即终止整轮会话。',
    includeTraceObserver: true,
    includeWebApiObserver: true,
  },
  {
    name: 'session/after-tool',
    section: 'session',
    dispatchKind: 'serial',
    gateLabel: 'ctx.serial · 关口四',
    emitterFileId: 'sessions',
    emitterFunctionId: 'sessions:Session.executeToolCalls',
    emitterFileRelPath: 'src/Sessions.ts',
    emitPattern: /ctx\.serial\(\s*'session\/after-tool'/u,
    summary: '工具产出结果入历史前串行审查：可改写/脱敏 toolDone.outcome 或写入 stop 终止后续推理。',
    includeTraceObserver: true,
    includeWebApiObserver: true,
  },
  {
    name: 'session/new-message',
    section: 'session',
    dispatchKind: 'emit',
    gateLabel: 'ctx.emit · 消息通知',
    emitterFileId: 'sessions',
    emitterFunctionId: 'sessions:Session.append',
    emitterFileRelPath: 'src/Sessions.ts',
    emitPattern: /ctx\.emit\(\s*'session\/new-message'/u,
    summary: '每当 user / assistant / toolResult 消息写入历史时异步广播，不可拦截。',
    includeTraceObserver: true,
    includeWebApiObserver: true,
  },
  {
    name: 'session/change',
    section: 'session',
    dispatchKind: 'emit',
    gateLabel: 'ctx.emit · 状态通知',
    emitterFileId: 'sessions',
    emitterFunctionId: 'sessions:Session.transition',
    emitterFileRelPath: 'src/Sessions.ts',
    emitPattern: /ctx\.emit\(\s*'session\/change'/u,
    summary: '会话状态在 idle / running / done / stopped / failed 间切换时广播，驱动界面实时刷新与协同流转。',
    includeTraceObserver: true,
    includeWebApiObserver: false,
  },
];

/**
 * 统计源码去除注释与空行后的纯代码行数（与骨架红线口径一致）。
 * @param sourceText 完整源文本。
 * @returns 纯代码行数。
 */
function countPureCodeLines(sourceText: string): number {
  const withoutBlockComments = sourceText.replace(/\/\*[\s\S]*?\*\//gu, (blockText) =>
    blockText.replace(/[^\n]/gu, ''),
  );
  const lines = withoutBlockComments.split(/\r?\n/u);
  let pureCount = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('//')) {
      continue;
    }
    pureCount += 1;
  }
  return pureCount;
}

/**
 * 统计源码有效总行数（忽略末尾换行产生的空尾行）。
 * @param sourceText 完整源文本。
 * @returns 有效总行数。
 */
function countRawLines(sourceText: string): number {
  const normalized = sourceText.replace(/\r\n/gu, '\n').replace(/\n$/u, '');
  if (normalized.length === 0) return 0;

  return normalized.split('\n').length;
}

/**
 * 计算单行代码中的花括号净增量（剥离普通字符串、模板字符串与行注释以防误计）。
 * @param lineText 单行源码。
 * @returns 该行 `{` 减 `}` 的净变化量与是否出现过 `{`。
 */
function scanLineBraceDelta(lineText: string): { readonly delta: number; readonly sawOpen: boolean } {
  let delta = 0;
  let sawOpen = false;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;

  for (let idx = 0; idx < lineText.length; idx += 1) {
    const ch = lineText[idx];
    const nextCh = lineText[idx + 1];
    if (ch === undefined) {
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble || inTemplate) && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && !inDouble && !inTemplate && ch === '/' && nextCh === '/') {
      break;
    }
    if (!inDouble && !inTemplate && ch === '\'') {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      continue;
    }
    if (ch === '{') {
      delta += 1;
      sawOpen = true;
    }
    if (ch === '}') {
      delta -= 1;
    }
  }
  return { delta, sawOpen };
}

/**
 * 从源码行数组中定位锚点所在起始行与对应花括号块的精确结束行（1 基）。
 * @param lines 按行拆分的源码数组。
 * @param anchor 待匹配的确定性代码锚点文本。
 * @param fileRelPath 当前文件相对路径（用于报错定位）。
 * @returns 起始行号与结束行号。
 */
function findAnchorBlockRange(
  lines: readonly string[],
  anchor: string,
  fileRelPath: string,
): { readonly startLine: number; readonly endLine: number } {
  let startIdx = -1;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    if (lineText !== undefined && lineText.includes(anchor)) {
      startIdx = idx;
      break;
    }
  }
  if (startIdx < 0) {
    throw new Error(`Gen_Skeleton_Spine：在 ${fileRelPath} 中未找到锚点 "${anchor}"`);
  }

  let depth = 0;
  let opened = false;
  for (let idx = startIdx; idx < lines.length; idx += 1) {
    const lineText = lines[idx] ?? '';
    const scanned = scanLineBraceDelta(lineText);
    if (scanned.sawOpen) {
      opened = true;
    }
    depth += scanned.delta;
    if (opened && depth <= 0) {
      return {
        startLine: startIdx + 1,
        endLine: idx + 1,
      };
    }
  }
  return {
    startLine: startIdx + 1,
    endLine: lines.length,
  };
}

/**
 * 在源码中定位符合正则模式的首行行号（1 基）。
 * @param lines 源码行数组。
 * @param pattern 正则表达式。
 * @param label 描述名称（用于错误提示）。
 * @returns 命中的 1 基行号。
 */
function findFirstMatchingLine(lines: readonly string[], pattern: RegExp, label: string): number {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    if (lineText !== undefined && pattern.test(lineText)) return idx + 1;
  }
  throw new Error(`Gen_Skeleton_Spine：未匹配到 ${label}`);
}

/**
 * 从 Main.ts 中提取 createApp 内部 4 个装配阶段的实时行号区间。
 * @param mainLines src/Main.ts 行数组。
 * @returns 4 步装配明细数组。
 */
function extractCreateAppSteps(
  mainLines: readonly string[],
): ReadonlyArray<{ readonly label: string; readonly lineRange: string; readonly detail: string }> {
  const step1Start = findFirstMatchingLine(mainLines, /ctx\.plugin\(resourcesMod\.Resources/u, 'Main Step1 start');
  const step1End = findFirstMatchingLine(mainLines, /ctx\.plugin\(sessionsMod\.Sessions/u, 'Main Step1 end');
  const step2Start = findFirstMatchingLine(mainLines, /const pluginConfigMap =/u, 'Main Step2 start');
  const step2LoopRange = findAnchorBlockRange(
    mainLines,
    'for (const pluginName of orderedPluginNames)',
    'src/Main.ts',
  );
  const step3Start = findFirstMatchingLine(mainLines, /if \(appOptions\.startHttp === true\)/u, 'Main Step3 start');
  const step3End = findFirstMatchingLine(mainLines, /await httpServer\.start\(\);/u, 'Main Step3 end');
  const step4Line = findFirstMatchingLine(mainLines, /ctx\.emit\(\s*'ready'/u, 'Main Step4 ready');

  return [
    {
      label: 'Step 1 · 挂载 3 大核心服务',
      lineRange: `L${String(step1Start)}-${String(step1End)}`,
      detail: '按固定顺序挂载 Resources → Tools → Sessions，奠定配置、工具与会话底座。',
    },
    {
      label: 'Step 2 · 拓扑挂载内置插件',
      lineRange: `L${String(step2Start)}-${String(step2LoopRange.endLine)}`,
      detail: '经 plugins/Index.ts 按 inject/optionalInject 拓扑排序挂载配置插件并登记 pluginStatus。',
    },
    {
      label: 'Step 3 · 启动 HTTP 并注册路由',
      lineRange: `L${String(step3Start)}-${String(step3End + 1)}`,
      detail: 'startHttp 为真时创建 JimuHttpServer，串行触发 http/register 挂载全部插件路由后 start()。',
    },
    {
      label: 'Step 4 · 广播 ready 开工信号',
      lineRange: `L${String(step4Line)}`,
      detail: '向全部已挂载插件发射 ready(argv)，触发工具注册、外设长连接与定时任务启动。',
    },
  ];
}

/**
 * 递归列出目录下全部 .ts 文件路径（按正斜杠相对路径稳定排序）。
 * @param dirPath 待遍历目录绝对路径。
 * @returns 排序后的文件绝对路径数组。
 */
function walkTsFiles(dirPath: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) return results;

  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * 根据字符偏移量计算在源文本中的 1 基行号。
 * @param sourceText 完整源码文本。
 * @param charOffset 0 基字符偏移位置。
 * @returns 1 基行号。
 */
function getLineNumberAtOffset(sourceText: string, charOffset: number): number {
  let lineNum = 1;
  const boundedEnd = Math.min(charOffset, sourceText.length);
  for (let idx = 0; idx < boundedEnd; idx += 1) {
    if (sourceText.charCodeAt(idx) === 10) {
      lineNum += 1;
    }
  }
  return lineNum;
}

/**
 * 获取某插件文件订阅某事件的中文职责说明。
 * @param pluginName 插件目录名。
 * @param fileShortName 文件短名。
 * @param eventName 订阅的核心事件名。
 * @returns 中文职责说明。
 */
function getListenerRoleSummary(
  pluginName: string,
  fileShortName: string,
  eventName: SkeletonEventName,
): string {
  const exactKey = `${pluginName}/${fileShortName}|${eventName}`;
  const exactDesc = LISTENER_ROLE_MAP[exactKey];
  if (exactDesc !== undefined) return exactDesc;

  const fallbackByEvent: Readonly<Record<SkeletonEventName, string>> = {
    'http/register': '向 Fastify HTTP 实例注册插件业务路由',
    ready: '响应系统就绪信号完成工具注册或后台启动',
    'config/reloaded': '响应配置热重载事件刷新内存状态',
    'session/before-model': '在模型调用前参与请求改写或推理响应',
    'session/after-model': '在模型返回后执行回答审查与约束校验',
    'session/before-tool': '在工具执行前参与权限与安全拦截审查',
    'session/after-tool': '在工具产出入历史前审查或改写输出结果',
    'session/new-message': '监听会话新增消息事件执行旁路处理',
    'session/change': '监听会话状态切换事件同步外部状态',
  };
  return fallbackByEvent[eventName];
}

/**
 * 扫描 src/plugins 下全部 .ts 文件中的真实 ctx.on(...) 订阅（支持单行与多行换行写法）。
 * @param repoRoot 仓库根目录。
 * @returns 按事件名分组的真实插件监听列表，以及 internal/dispatch 旁路观测器记录。
 */
function scanPluginListeners(repoRoot: string): {
  readonly byEvent: ReadonlyMap<SkeletonEventName, ScannedPluginListener[]>;
  readonly traceObserver: ScannedDispatchObserver | undefined;
  readonly webApiObserver: ScannedDispatchObserver | undefined;
} {
  const byEvent = new Map<SkeletonEventName, ScannedPluginListener[]>();
  for (const eventSpec of EVENT_SPECS) {
    byEvent.set(eventSpec.name, []);
  }

  let traceObserver: ScannedDispatchObserver | undefined;
  let webApiObserver: ScannedDispatchObserver | undefined;

  const pluginsRoot = path.join(repoRoot, 'src', 'plugins');
  const tsFiles = walkTsFiles(pluginsRoot);
  const ctxOnPattern = /\bctx\.on\(\s*['"]([^'"]+)['"]/gu;
  const dispatchPattern = /\bctx\.on\(\s*['"]internal\/dispatch['"]/gu;

  for (const absFile of tsFiles) {
    const relFromRepo = path.relative(repoRoot, absFile).split(path.sep).join('/');
    const relFromPlugins = path.relative(pluginsRoot, absFile).split(path.sep).join('/');
    const pathParts = relFromPlugins.split('/');
    if (pathParts.length < 2) {
      continue;
    }
    const pluginName = pathParts[0] ?? '';
    const fileShortName = pathParts.slice(1).join('/');
    const pluginTier = PLUGIN_TIER_MAP[pluginName] ?? 'extension';
    const sourceText = fs.readFileSync(absFile, 'utf8');

    for (const match of sourceText.matchAll(ctxOnPattern)) {
      const eventName = match[1];
      const matchIndex = match.index;
      if (eventName === undefined || matchIndex === undefined || !CORE_EVENT_SET.has(eventName)) {
        continue;
      }

      const typedEventName = eventName as SkeletonEventName;
      const eventLiteralOffset = sourceText.indexOf(eventName, matchIndex);
      let lineOffset = matchIndex;
      if (eventLiteralOffset >= 0) {
        lineOffset = eventLiteralOffset;
      }
      const line = getLineNumberAtOffset(sourceText, lineOffset);

      //M 在后续 6000 字符范围内（仅检查闭合参数前）精确判断是否声明了 { prepend: true }。
      const callSnippet = sourceText.slice(matchIndex, Math.min(sourceText.length, matchIndex + 16000));
      const prepend = detectPrependOption(callSnippet);

      const bucket = byEvent.get(typedEventName);
      if (bucket !== undefined) {
        bucket.push({
          pluginName,
          pluginTier,
          fileRelPath: relFromRepo,
          fileShortName,
          eventName: typedEventName,
          line,
          prepend,
          roleSummary: getListenerRoleSummary(pluginName, fileShortName, typedEventName),
        });
      }
    }

    for (const dispatchMatch of sourceText.matchAll(dispatchPattern)) {
      const dispatchIndex = dispatchMatch.index;
      if (dispatchIndex === undefined) {
        continue;
      }
      const line = getLineNumberAtOffset(sourceText, dispatchIndex);
      if (pluginName === 'trace' && fileShortName === 'index.ts') {
        traceObserver = {
          pluginName: 'trace',
          fileRelPath: relFromRepo,
          fileShortName,
          line,
          roleSummary: '经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照',
        };
      }
      if (pluginName === 'web-api' && fileShortName === 'index.ts') {
        webApiObserver = {
          pluginName: 'web-api',
          fileRelPath: relFromRepo,
          fileShortName,
          line,
          roleSummary: '经 internal/dispatch 旁路向在线会话 SSE 流实时推送过程步骤',
        };
      }
    }
  }

  for (const list of byEvent.values()) {
    list.sort((left, right) => {
      const tierWeight: Readonly<Record<SkeletonPluginTier, number>> = {
        canonical: 0,
        extension: 1,
        test: 2,
      };
      const tierDiff = tierWeight[left.pluginTier] - tierWeight[right.pluginTier];
      if (tierDiff !== 0) return tierDiff;

      const pluginDiff = left.pluginName.localeCompare(right.pluginName);
      if (pluginDiff !== 0) return pluginDiff;

      const fileDiff = left.fileShortName.localeCompare(right.fileShortName);
      if (fileDiff !== 0) return fileDiff;

      return left.line - right.line;
    });
  }

  return { byEvent, traceObserver, webApiObserver };
}

/**
 * 检查单个 ctx.on(...) 调用表达式的第三个参数是否声明了 `{ prepend: true }`。
 * @param callSnippet 从 `ctx.on(` 开始的源码切片。
 * @returns 若该调用带 `{ prepend: true }` 返回 true。
 */
function detectPrependOption(callSnippet: string): boolean {
  const openIdx = callSnippet.indexOf('(');
  if (openIdx < 0) return false;

  let parenDepth = 0;
  let endIdx = -1;
  for (let idx = openIdx; idx < callSnippet.length; idx += 1) {
    const ch = callSnippet[idx];
    if (ch === '(') {
      parenDepth += 1;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        endIdx = idx;
        break;
      }
    }
  }
  if (endIdx < 0) return false;

  const tailWindow = callSnippet.slice(Math.max(openIdx, endIdx - 48), endIdx);
  return /\{\s*prepend\s*:\s*true\s*\}/u.test(tailWindow);
}

/**
 * 扫描仓库 4 个核心骨架文件与全部插件事件监听，产出结构化骨架竖图快照。
 * @param repoRoot 仓库根目录绝对路径（默认当前仓库根）。
 * @returns 完整实时扫描快照对象。
 */
export function scanSkeletonSpineData(repoRoot: string = DEFAULT_REPO_ROOT): SkeletonSpineSnapshot {
  const fileTextMap = new Map<SkeletonFileId, { readonly text: string; readonly lines: readonly string[] }>();
  for (const spec of FILE_SPECS) {
    const absPath = path.resolve(repoRoot, spec.relPath);
    const text = fs.readFileSync(absPath, 'utf8');
    const lines = text.split(/\r?\n/u);
    fileTextMap.set(spec.id, { text, lines });
  }

  //M 先定位全部 9 个事件的精确发射行号，供函数卡片内联徽章与右侧事件卡共享。
  const eventLineMap = new Map<SkeletonEventName, number>();
  for (const evSpec of EVENT_SPECS) {
    const fileEntry = fileTextMap.get(evSpec.emitterFileId);
    if (fileEntry === undefined) {
      throw new Error(`Gen_Skeleton_Spine：缺失骨架文件缓存 ${evSpec.emitterFileId}`);
    }
    const emitLine = findFirstMatchingLine(
      fileEntry.lines,
      evSpec.emitPattern,
      `${evSpec.emitterFileRelPath} -> ${evSpec.name}`,
    );
    eventLineMap.set(evSpec.name, emitLine);
  }

  const eventDispatchMap = new Map<SkeletonEventName, SkeletonEventDispatchKind>();
  for (const evSpec of EVENT_SPECS) {
    eventDispatchMap.set(evSpec.name, evSpec.dispatchKind);
  }

  const scannedFiles: ScannedSkeletonFile[] = [];
  let totalPureCodeLines = 0;
  let totalRawLines = 0;

  for (const fileSpec of FILE_SPECS) {
    const fileEntry = fileTextMap.get(fileSpec.id);
    if (fileEntry === undefined) {
      throw new Error(`Gen_Skeleton_Spine：缺少文件 ${fileSpec.relPath}`);
    }
    const pureCodeLines = countPureCodeLines(fileEntry.text);
    const rawLines = countRawLines(fileEntry.text);
    totalPureCodeLines += pureCodeLines;
    totalRawLines += rawLines;

    const scannedFns: ScannedFunctionEntry[] = [];
    for (const fnSpec of fileSpec.functions) {
      const range = findAnchorBlockRange(fileEntry.lines, fnSpec.anchor, fileSpec.relPath);
      const emittedEvents: Array<{
        readonly eventName: SkeletonEventName;
        readonly dispatchKind: SkeletonEventDispatchKind;
        readonly line: number;
      }> = [];
      for (const evName of fnSpec.emittedEventNames ?? []) {
        const emitLine = eventLineMap.get(evName);
        const dispatchKind = eventDispatchMap.get(evName);
        if (emitLine !== undefined && dispatchKind !== undefined) {
          emittedEvents.push({ eventName: evName, dispatchKind, line: emitLine });
        }
      }

      let steps:
        | ReadonlyArray<{ readonly label: string; readonly lineRange: string; readonly detail: string }>
        | undefined;
      if (fnSpec.id === 'main:createApp') {
        steps = extractCreateAppSteps(fileEntry.lines);
      }

      const scannedFn: {
        id: string;
        fileId: SkeletonFileId;
        className?: string;
        signature: string;
        displayName: string;
        startLine: number;
        endLine: number;
        summary: string;
        isEntryStart?: boolean;
        steps?: ReadonlyArray<{ readonly label: string; readonly lineRange: string; readonly detail: string }>;
        emittedEvents: ReadonlyArray<{
          readonly eventName: SkeletonEventName;
          readonly dispatchKind: SkeletonEventDispatchKind;
          readonly line: number;
        }>;
      } = {
        id: fnSpec.id,
        fileId: fileSpec.id,
        signature: fnSpec.signature,
        displayName: fnSpec.displayName,
        startLine: range.startLine,
        endLine: range.endLine,
        summary: fnSpec.summary,
        emittedEvents,
      };
      if (fnSpec.className !== undefined) {
        scannedFn.className = fnSpec.className;
      }
      if (fnSpec.isEntryStart !== undefined) {
        scannedFn.isEntryStart = fnSpec.isEntryStart;
      }
      if (steps !== undefined) {
        scannedFn.steps = steps;
      }
      scannedFns.push(scannedFn);
    }

    //G 严格按源码 startLine 升序排列，确保每个文件大框与真实 .ts 源码自上而下完全同序。
    scannedFns.sort((left, right) => left.startLine - right.startLine);

    scannedFiles.push({
      id: fileSpec.id,
      relPath: fileSpec.relPath,
      title: fileSpec.title,
      subtitle: fileSpec.subtitle,
      serviceBadge: fileSpec.serviceBadge,
      totalLines: rawLines,
      pureCodeLines,
      functions: scannedFns,
    });
  }

  const pluginScan = scanPluginListeners(repoRoot);
  const scannedEvents: ScannedSkeletonEvent[] = [];
  for (const evSpec of EVENT_SPECS) {
    const emitLine = eventLineMap.get(evSpec.name);
    if (emitLine === undefined) {
      throw new Error(`Gen_Skeleton_Spine：事件 ${evSpec.name} 缺少发射行号`);
    }
    const dispatchObservers: ScannedDispatchObserver[] = [];
    if (evSpec.includeTraceObserver && pluginScan.traceObserver !== undefined) {
      dispatchObservers.push(pluginScan.traceObserver);
    }
    if (evSpec.includeWebApiObserver && pluginScan.webApiObserver !== undefined) {
      dispatchObservers.push(pluginScan.webApiObserver);
    }

    scannedEvents.push({
      name: evSpec.name,
      section: evSpec.section,
      dispatchKind: evSpec.dispatchKind,
      gateLabel: evSpec.gateLabel,
      emitterFileId: evSpec.emitterFileId,
      emitterFunctionId: evSpec.emitterFunctionId,
      emitterFileRelPath: evSpec.emitterFileRelPath,
      emitLine,
      summary: evSpec.summary,
      listeners: pluginScan.byEvent.get(evSpec.name) ?? [],
      dispatchObservers,
    });
  }

  return {
    schemaVersion: 1,
    totalPureCodeLines,
    totalRawLines,
    files: scannedFiles,
    events: scannedEvents,
  };
}

/**
 * 将长 JSON 字符串值按安全宽度格式化为符合 JM009（≤120 列）的 TypeScript 源码。
 * @param snapshot 扫描结果快照对象。
 * @returns 可直接落盘并通过 web ESLint 检查的 TypeScript 文件内容。
 */
function renderGeneratedTsModule(snapshot: SkeletonSpineSnapshot): string {
  const jsonLines = JSON.stringify(snapshot, null, 2).split('\n');
  const wrappedLines: string[] = [];

  for (const rawLine of jsonLines) {
    if (rawLine.length <= 116) {
      wrappedLines.push(rawLine);
      continue;
    }
    //M 将超宽 JSON 字符串属性行拆成多行拼接，确保零行突破 JM009 120 字符红线。
    const propMatch = /^(\s*"[^"]+":\s*)"(.*)"(,?)$/u.exec(rawLine);
    if (propMatch === null) {
      wrappedLines.push(rawLine);
      continue;
    }
    const prefix = propMatch[1] ?? '';
    const rawVal = propMatch[2] ?? '';
    const trailingComma = propMatch[3] ?? '';
    const indentMatch = /^(\s*)/u.exec(prefix);
    const baseIndent = indentMatch?.[1] ?? '';
    const chunkIndent = `${baseIndent}  `;
    const maxChunkLen = 72;
    const chunks: string[] = [];
    for (let cursor = 0; cursor < rawVal.length; cursor += maxChunkLen) {
      chunks.push(rawVal.slice(cursor, cursor + maxChunkLen));
    }
    wrappedLines.push(`${prefix}`);
    for (let idx = 0; idx < chunks.length; idx += 1) {
      const piece = chunks[idx] ?? '';
      let suffix = ' +';
      if (idx === chunks.length - 1) {
        suffix = trailingComma;
      }
      wrappedLines.push(`${chunkIndent}"${piece}"${suffix}`);
    }
  }

  const headerLines = [
    '/**',
    ' * 自动生成的 JimuBots 核心骨架竖图静态快照（由 scripts/Gen_Skeleton_Spine.ts 扫描源码生成，请勿手工修改）。',
    ' * 包含 4 个核心骨架文件的实时函数行号区间、9 个核心事件发射行号及 src/plugins 真实订阅清单。',
    ' */',
    '',
    '/** 核心骨架文件唯一标识。 */',
    "export type SkeletonFileId = 'main' | 'resources' | 'tools' | 'sessions';",
    '',
    '/** 骨架发射的 9 个核心事件名称联合类型。 */',
    'export type SkeletonEventName =',
    "  | 'http/register'",
    "  | 'ready'",
    "  | 'config/reloaded'",
    "  | 'session/before-model'",
    "  | 'session/after-model'",
    "  | 'session/before-tool'",
    "  | 'session/after-tool'",
    "  | 'session/new-message'",
    "  | 'session/change';",
    '',
    '/** 事件派发模式（串行可拦截关口 vs 异步不可拦截通知）。 */',
    "export type SkeletonEventDispatchKind = 'serial' | 'emit';",
    '',
    '/** 插件分层标识。 */',
    "export type SkeletonPluginTier = 'canonical' | 'extension' | 'test';",
    '',
    '/** 函数卡片内的分步说明条目。 */',
    'export interface SkeletonFunctionStep {',
    '  readonly label: string;',
    '  readonly lineRange: string;',
    '  readonly detail: string;',
    '}',
    '',
    '/** 函数卡片内联标注的发射事件条目。 */',
    'export interface SkeletonEmittedEventRef {',
    '  readonly eventName: SkeletonEventName;',
    '  readonly dispatchKind: SkeletonEventDispatchKind;',
    '  readonly line: number;',
    '}',
    '',
    '/** 单个函数或入口区块的实时扫描条目。 */',
    'export interface SkeletonFunctionSnapshot {',
    '  readonly id: string;',
    '  readonly fileId: SkeletonFileId;',
    '  readonly className?: string;',
    '  readonly signature: string;',
    '  readonly displayName: string;',
    '  readonly startLine: number;',
    '  readonly endLine: number;',
    '  readonly summary: string;',
    '  readonly isEntryStart?: boolean;',
    '  readonly steps?: readonly SkeletonFunctionStep[];',
    '  readonly emittedEvents: readonly SkeletonEmittedEventRef[];',
    '}',
    '',
    '/** 单个核心骨架文件的实时扫描条目。 */',
    'export interface SkeletonFileSnapshot {',
    '  readonly id: SkeletonFileId;',
    '  readonly relPath: string;',
    '  readonly title: string;',
    '  readonly subtitle: string;',
    '  readonly serviceBadge: string;',
    '  readonly totalLines: number;',
    '  readonly pureCodeLines: number;',
    '  readonly functions: readonly SkeletonFunctionSnapshot[];',
    '}',
    '',
    '/** 单个插件文件的真实事件监听记录。 */',
    'export interface SkeletonPluginListenerSnapshot {',
    '  readonly pluginName: string;',
    '  readonly pluginTier: SkeletonPluginTier;',
    '  readonly fileRelPath: string;',
    '  readonly fileShortName: string;',
    '  readonly eventName: SkeletonEventName;',
    '  readonly line: number;',
    '  readonly prepend: boolean;',
    '  readonly roleSummary: string;',
    '}',
    '',
    '/** 经 Cordis internal/dispatch 旁路监听全部事件的观测器记录。 */',
    'export interface SkeletonDispatchObserverSnapshot {',
    '  readonly pluginName: string;',
    '  readonly fileRelPath: string;',
    '  readonly fileShortName: string;',
    '  readonly line: number;',
    '  readonly roleSummary: string;',
    '}',
    '',
    '/** 单个核心事件的完整发射与订阅快照。 */',
    'export interface SkeletonEventSnapshot {',
    '  readonly name: SkeletonEventName;',
    '  readonly section: \'lifecycle\' | \'session\';',
    '  readonly dispatchKind: SkeletonEventDispatchKind;',
    '  readonly gateLabel: string;',
    '  readonly emitterFileId: SkeletonFileId;',
    '  readonly emitterFunctionId: string;',
    '  readonly emitterFileRelPath: string;',
    '  readonly emitLine: number;',
    '  readonly summary: string;',
    '  readonly listeners: readonly SkeletonPluginListenerSnapshot[];',
    '  readonly dispatchObservers: readonly SkeletonDispatchObserverSnapshot[];',
    '}',
    '',
    '/** 全量核心骨架竖图静态快照数据结构。 */',
    'export interface SkeletonSpineSnapshotData {',
    '  readonly schemaVersion: number;',
    '  readonly totalPureCodeLines: number;',
    '  readonly totalRawLines: number;',
    '  readonly files: readonly SkeletonFileSnapshot[];',
    '  readonly events: readonly SkeletonEventSnapshot[];',
    '}',
    '',
    '/** 由 scripts/Gen_Skeleton_Spine.ts 自动同步生成的最新骨架竖图快照。 */',
    `export const SKELETON_SPINE_SNAPSHOT: SkeletonSpineSnapshotData = ${wrappedLines.join('\n')};`,
    '',
  ];

  return headerLines.join('\n');
}

/**
 * 扫描当前仓库源码并将最新快照写入 `web/SkeletonSpineGenerated.ts`（仅内容变化时落盘）。
 * @param repoRoot 仓库根目录绝对路径（默认当前仓库根）。
 * @returns 输出文件绝对路径与本次快照数据。
 */
export function generateSkeletonSpineData(repoRoot: string = DEFAULT_REPO_ROOT): {
  readonly outputPath: string;
  readonly snapshot: SkeletonSpineSnapshot;
  readonly changed: boolean;
} {
  const snapshot = scanSkeletonSpineData(repoRoot);
  const outputPath = path.resolve(repoRoot, GENERATED_OUTPUT_REL_PATH);
  const rendered = renderGeneratedTsModule(snapshot);

  let changed = true;
  if (fs.existsSync(outputPath)) {
    const existing = fs.readFileSync(outputPath, 'utf8');
    if (existing === rendered) {
      changed = false;
    }
  }
  if (changed) {
    fs.writeFileSync(outputPath, rendered, 'utf8');
  }
  return { outputPath, snapshot, changed };
}

const isDirectMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isDirectMain) {
  const result = generateSkeletonSpineData(DEFAULT_REPO_ROOT);
  const fnTotal = result.snapshot.files.reduce((sum, file) => sum + file.functions.length, 0);
  const listenerTotal = result.snapshot.events.reduce((sum, ev) => sum + ev.listeners.length, 0);
  let statusTag = 'unchanged';
  if (result.changed) {
    statusTag = 'updated';
  }
  console.log(
    `[gen:skeleton-spine] ${statusTag}: ${result.snapshot.files.length} files, `
      + `${String(fnTotal)} functions, ${result.snapshot.events.length} events, `
      + `${String(listenerTotal)} listeners -> ${GENERATED_OUTPUT_REL_PATH}`,
  );
}
