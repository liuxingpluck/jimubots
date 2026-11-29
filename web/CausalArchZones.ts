/**
 * JimuBots 8 大插件分区深层代码蓝图、需求工单持久化与改造指令编译器：
 * - 为全部 8 个架构分区提供基于真实源码核验的函数/方法清单、数据表/持久化存储定义、核心 TS 类型与运行时状态变量；
 * - 重点强化 feishu 飞书通道插件与 core 公共核心区的全量函数、缓存去重机制、存储文件与配置字段覆盖；
 * - 提供前端 localStorage（jb_arch_plugin_requirements_v1）需求备注增删改查及精准改造指令文本编译能力。
 */
import type * as types from './Types.ts';

/** 8 大插件与公共核心分区唯一标识枚举（与 CausalArchData.ts 保持一致）。 */
export type BlueprintZoneId =
  | 'core'
  | 'feishu'
  | 'agent-core'
  | 'collab'
  | 'ctlist'
  | 'memory-kb'
  | 'runtime-tools'
  | 'trace-web';

/** 插件内部函数与方法蓝图条目。 */
export interface PluginFunctionSpec {
  readonly name: string;             /** 函数、类方法或工具名称 */
  readonly filePath: string;         /** 所属源码相对路径 */
  readonly signature: string;        /** TypeScript 参数与返回类型签名 */
  readonly purpose: string;          /** 中文职责说明 */
  readonly linkedNodeId?: string;    /** 可选关联的画布节点 ID（点击可定位） */
}

/** 数据表字段或文件键值结构描述条目。 */
export interface PluginTableColumnSpec {
  readonly name: string;    /** 物理列名或 JSON 键名 */
  readonly type: string;    /** 字段数据类型 */
  readonly desc: string;    /** 中文作用说明 */
}

/** 插件涉及的数据表、JSON/Markdown 持久化存储或内存状态索引。 */
export interface PluginTableSpec {
  readonly name: string;                                      /** 表名、文件名或缓存容器名 */
  readonly kind: 'sqlite' | 'file' | 'memory' | 'config';    /** 存储介质分类 */
  readonly location: string;                                  /** 物理表名或运行时相对路径 */
  readonly purpose: string;                                   /** 存储用途中文说明 */
  readonly columns: readonly PluginTableColumnSpec[];         /** 核心列或键值结构清单 */
}

/** 插件导出的核心 TypeScript 类型、接口或服务类清单。 */
export interface PluginTypeSpec {
  readonly name: string;                  /** 类型、接口或类名 */
  readonly kind: 'interface' | 'type' | 'class';    /** 语法分类 */
  readonly filePath: string;              /** 声明所在源码相对路径 */
  readonly keyFields: readonly string[];  /** 核心字段或成员概览 */
  readonly purpose: string;               /** 类型职责中文说明 */
}

/** 插件关键运行时状态变量条目（静态默认值 + 回放叠加透视）。 */
export interface PluginRuntimeVarSpec {
  readonly key: string;           /** 状态变量名或属性路径 */
  readonly type: string;          /** 变量类型 */
  readonly source: string;        /** 所在服务或模块来源 */
  readonly defaultValue: string;  /** 静态默认值或初始状态说明 */
  readonly desc: string;          /** 运行时语义中文说明 */
}

/** 单个插件/核心分区的完整源码级蓝图定义。 */
export interface PluginZoneBlueprint {
  readonly zoneId: BlueprintZoneId;                       /** 分区唯一 ID */
  readonly pluginKey: string;                             /** 代码模块或插件注册键名 */
  readonly roleSummary: string;                           /** 分区职责深度说明 */
  readonly entryFiles: readonly string[];                 /** 主要源码文件路径清单 */
  readonly functions: readonly PluginFunctionSpec[];      /** 核验后的真实函数/方法清单 */
  readonly tables: readonly PluginTableSpec[];            /** 数据表、持久化文件与内存索引清单 */
  readonly types: readonly PluginTypeSpec[];              /** 核心 TypeScript 接口与类型清单 */
  readonly runtimeStateKeys: readonly PluginRuntimeVarSpec[];    /** 关键运行时状态变量说明 */
}

/** Boss 在架构画布中为插件或节点填写的需求类别。 */
export type ArchRequirementKind = 'new_feature' | 'ui_ux' | 'bugfix' | 'schema_field';

/** 需求类型展示元信息（遵循 JM003 禁用 switch）。 */
export interface ArchRequirementKindMeta {
  readonly kind: ArchRequirementKind;    /** 类型枚举值 */
  readonly label: string;                /** 中文短标签 */
  readonly tagColor: string;             /** AntD Tag 颜色标识 */
}

/** 需求类型元信息查找表（遵循 JM003 禁 switch）。 */
export const ARCH_REQUIREMENT_KIND_META: Readonly<Record<ArchRequirementKind, ArchRequirementKindMeta>> = {
  new_feature: { kind: 'new_feature', label: '新功能', tagColor: 'blue' },
  ui_ux: { kind: 'ui_ux', label: '改交互', tagColor: 'purple' },
  bugfix: { kind: 'bugfix', label: '修缺陷', tagColor: 'red' },
  schema_field: { kind: 'schema_field', label: '加字段', tagColor: 'green' },
};

/** 有序需求分类选项数组。 */
export const ARCH_REQUIREMENT_KINDS: readonly ArchRequirementKind[] = [
  'new_feature',
  'ui_ux',
  'bugfix',
  'schema_field',
];

/** 单条持久化的插件/节点改造需求备注。 */
export interface ArchRequirementNote {
  readonly id: string;                       /** 需求条目唯一 ID */
  readonly targetType: 'zone' | 'node';      /** 目标对象分类（插件分区或单节点） */
  readonly targetId: string;                 /** 分区 ID 或节点 ID */
  readonly zoneId: BlueprintZoneId;          /** 所属插件分区 ID */
  readonly kind: ArchRequirementKind;        /** 需求标签类型 */
  readonly content: string;                  /** 需求具体描述文本 */
  readonly done: boolean;                    /** 是否已处理完成 */
  readonly createdAt: number;                /** 创建毫秒时间戳 */
  readonly updatedAt: number;                /** 最近更新毫秒时间戳 */
}

/** 最小化持久化存储接口（兼容浏览器 localStorage 与单测内存桩）。 */
export interface ArchRequirementStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 架构画布需求备忘录在 localStorage 中的持久化键名。 */
export const ARCH_REQUIREMENTS_STORAGE_KEY = 'jb_arch_plugin_requirements_v1';

/** 8 大插件与公共核心区的 100% 真实源码级蓝图索引。 */
export const ARCH_ZONE_BLUEPRINTS: Readonly<Record<BlueprintZoneId, PluginZoneBlueprint>> = {
  core: {
    zoneId: 'core',
    pluginKey: 'core-microkernel',
    roleSummary:
      '极简微内核底座：负责 CLI 解析、YAML 安全校验、Cordis 依赖拓扑装配、Fastify HTTP/鉴权守卫、'
      + 'Session 对话状态机、Tools 执行关口，以及 DB/Auth/Programs/SecurityGate 基础能力。',
    entryFiles: [
      'src/CliEntry.ts',
      'src/Main.ts',
      'src/Resources.ts',
      'src/Server.ts',
      'src/Sessions.ts',
      'src/Tools.ts',
      'src/plugins/Index.ts',
      'src/utils/Checks.ts',
      'src/utils/ConfigIO.ts',
      'src/utils/Security.ts',
      'src/utils/NetProxy.ts',
      'src/utils/WebStatic.ts',
      'src/utils/Version.ts',
      'src/plugins/db/index.ts',
      'src/plugins/db/Schema.ts',
      'src/plugins/auth/index.ts',
      'src/plugins/auth/Schema.ts',
      'src/plugins/programs/index.ts',
      'src/plugins/security-gate/Approval.ts',
      'src/plugins/security-gate/Decision.ts',
    ],
    functions: [
      {
        name: 'runMain',
        filePath: 'src/Main.ts',
        signature: '(argv: readonly string[], runtimeOptions?: RunMainRuntimeOptions) => Promise<number>',
        purpose: 'CLI 主入口分发 version / serve / db-migrate 子命令并等待优雅停机',
        linkedNodeId: 'boot-cli-argv',
      },
      {
        name: 'createApp',
        filePath: 'src/Main.ts',
        signature: '(appOptions?: CreateAppOptions) => Promise<JimuApp>',
        purpose: '装配核心骨架、按拓扑顺序挂载全部内置插件、启动 HTTP 并广播 ready 事件',
        linkedNodeId: 'boot-load-plugins',
      },
      {
        name: 'parseServeArgs',
        filePath: 'src/utils/Checks.ts',
        signature: '(args: readonly string[]) => RawServeInput',
        purpose: '解析 --host / --port / --data / --token 等命令行参数标志',
        linkedNodeId: 'boot-parse-cli',
      },
      {
        name: 'checkServeOptions',
        filePath: 'src/utils/Checks.ts',
        signature: '(input: RawServeInput) => ServeOptions',
        purpose: '校验端口范围（0..65535）并拦截含绝对路径/盘符穿越的数据目录名',
        linkedNodeId: 'boot-parse-cli',
      },
      {
        name: 'checkYamlConfig',
        filePath: 'src/utils/Checks.ts',
        signature: '(written: unknown) => JimuConfig',
        purpose: '一次性结构化校验并补齐 config.yaml 默认值（server/plugins/bots/providers）',
        linkedNodeId: 'boot-runtime-config',
      },
      {
        name: 'resolveServeStartupOptions',
        filePath: 'src/utils/Checks.ts',
        signature: '(cli: RawServeInput, cfg?: JimuConfig) => ServeOptions',
        purpose: '按 CLI 显式传参优先、config.yaml 兜底规则合成 HTTP 启动参数',
        linkedNodeId: 'boot-runtime-config',
      },
      {
        name: 'Resources.reloadConfig',
        filePath: 'src/Resources.ts',
        signature: '() => JimuConfig',
        purpose: '重读磁盘 config.yaml、校验供应商密钥防劫持并广播 config/reloaded',
        linkedNodeId: 'boot-runtime-config',
      },
      {
        name: 'Resources.getRuntimeDir',
        filePath: 'src/Resources.ts',
        signature: '(subDir: string) => string',
        purpose: '安全创建并返回数据根目录下运行时子目录（拦截盘符与 .. 路径穿越）',
      },
      {
        name: 'sortPluginsByDependencies',
        filePath: 'src/plugins/Index.ts',
        signature: '(names: readonly string[]) => string[]',
        purpose: '对启用插件列表做 DAG 拓扑排序，保证依赖插件优先挂载',
        linkedNodeId: 'boot-load-plugins',
      },
      {
        name: 'getPlugin',
        filePath: 'src/plugins/Index.ts',
        signature: '(name: string) => BuiltinPluginModule | undefined',
        purpose: '按注册名或兼容别名解析内置 Cordis 插件模块',
        linkedNodeId: 'boot-load-plugins',
      },
      {
        name: 'JimuHttpServer.start',
        filePath: 'src/Server.ts',
        signature: '() => Promise<{ host: string; port: number }>',
        purpose: '启动 Fastify 5 HTTP 服务、绑定网卡端口并注册健康探针与关停入口',
        linkedNodeId: 'boot-http-bots',
      },
      {
        name: 'JimuHttpServer.getRequestAuth',
        filePath: 'src/Server.ts',
        signature: '(req: FastifyRequest) => AuthContext',
        purpose: '结合本机回环策略、管理员令牌与 AuthService 会话令牌核验调用者角色',
        linkedNodeId: 'boot-http-bots',
      },
      {
        name: 'Session.run',
        filePath: 'src/Sessions.ts',
        signature: '(promptText: string, options?: RunTurnOptions) => Promise<SessionTurnResult>',
        purpose: '推进单轮推理循环，依次触发 before-model / after-model / before-tool / after-tool 四关口',
        linkedNodeId: 'trace-exec-point',
      },
      {
        name: 'Tools.execute',
        filePath: 'src/Tools.ts',
        signature: '(call: ToolCall, session: Session, signal?: AbortSignal) => Promise<ToolOutcome>',
        purpose: '在 session/before-tool 安全审批关口放行后执行已注册工具并归档结果',
      },
      {
        name: 'readConfigFromDisk',
        filePath: 'src/utils/ConfigIO.ts',
        signature: '(filePath: string) => JimuConfig',
        purpose: '同步读取并解析校验磁盘 config.yaml 为强类型 JimuConfig 快照',
      },
      {
        name: 'writeConfigAtomic',
        filePath: 'src/utils/ConfigIO.ts',
        signature: '(input: WriteConfigAtomicInput) => void',
        purpose: '原子临时文件重命名写回 config.yaml，防止半写损坏配置文件',
      },
      {
        name: 'verifyRequestAuth',
        filePath: 'src/utils/Security.ts',
        signature: '(input: RequestAuthInput) => AuthContext',
        purpose: '统一校验静态管理令牌、协同节点令牌与用户登录会话，生成强类型 AuthContext',
      },
      {
        name: 'requireBossAdmin',
        filePath: 'src/utils/Security.ts',
        signature: '(auth: AuthContext) => void',
        purpose: '高敏管理接口强权限守卫（未登录 401、非主控管理员 403）',
      },
      {
        name: 'resolveSafeWorkspacePath',
        filePath: 'src/utils/Security.ts',
        signature: '(workspaceRoot: string, candidatePath: string) => string',
        purpose: 'Canonical 路径归一化 + realpath 符号链接边界校验，封禁越界读写',
      },
      {
        name: 'validateOutboundUrl',
        filePath: 'src/utils/Security.ts',
        signature: '(rawUrl: string, options?: OutboundUrlValidationOptions) => URL',
        purpose: '校验外联 URL 协议、端口与内网/元数据网段，防范 SSRF 攻击',
      },
      {
        name: 'registerWebAndWorkbenchRoutes',
        filePath: 'src/utils/WebStatic.ts',
        signature: '(input: RegisterWebRoutesInput) => void',
        purpose: '同源托管主控制台、工作台、/arch 静态架构页与知微网关受控反代',
        linkedNodeId: 'boot-http-bots',
      },
      {
        name: 'DbService.init',
        filePath: 'src/plugins/db/index.ts',
        signature: '() => Promise<void>',
        purpose: '初始化 SQLite/MySQL 连接池并校验 schema_version 与迁移账本',
      },
      {
        name: 'AuthService.login',
        filePath: 'src/plugins/auth/index.ts',
        signature: '(input: LoginInput) => Promise<LoginResult>',
        purpose: '执行 scrypt 密码核验并签发 SHA-256 哈希落库的登录会话令牌',
      },
      {
        name: 'ApprovalService.decideApproval',
        filePath: 'src/plugins/security-gate/Approval.ts',
        signature: '(input: DecideApprovalInput) => ApprovalRecord',
        purpose: '执行强核验并落定人工高危工具审批决议，唤醒阻塞等待的工具调用',
        linkedNodeId: 'trace-exec-point',
      },
      {
        name: 'DecisionService.judge',
        filePath: 'src/plugins/security-gate/Decision.ts',
        signature: '(input: DecisionJudgeInput) => Promise<DecisionJudgeResult>',
        purpose: '低思考决策预审评分：输出 pass / need_human / reject 风险等级判定',
      },
      {
        name: 'ProgramsService.startAutoPrograms',
        filePath: 'src/plugins/programs/index.ts',
        signature: '() => Promise<void>',
        purpose: '系统就绪后自动拉起随从托管外部子程序并启用环境隔离裁剪',
      },
    ],
    tables: [
      {
        name: 'schema_version',
        kind: 'sqlite',
        location: 'SQLite: schema_version',
        purpose: '全局组件表结构版本守卫表，启动时核验期望版本号一致（零在线 ALTER）',
        columns: [
          { name: 'component', type: 'TEXT PRIMARY KEY', desc: '组件/插件唯一主键名（如 bots/auth/tasks）' },
          { name: 'version', type: 'INTEGER NOT NULL', desc: '已生效整数版本号' },
          { name: 'updated_at', type: 'INTEGER NOT NULL', desc: '版本写入毫秒时间戳' },
        ],
      },
      {
        name: 'db_migrations',
        kind: 'sqlite',
        location: 'SQLite: db_migrations',
        purpose: '底层数据库显式迁移执行账本表（记录迁移序号与 SQL SHA-256 校验值）',
        columns: [
          { name: 'plugin', type: 'TEXT NOT NULL', desc: '所属插件命名空间' },
          { name: 'version', type: 'INTEGER NOT NULL', desc: '连续递增迁移序号' },
          { name: 'hash', type: 'TEXT NOT NULL', desc: '规范化迁移 SQL SHA-256 摘要' },
          { name: 'applied_at', type: 'INTEGER NOT NULL', desc: '迁移提交毫秒时间戳' },
        ],
      },
      {
        name: 'users',
        kind: 'sqlite',
        location: 'SQLite: users',
        purpose: '多账号认证与角色权限主表（支持工作区白名单与 scrypt 密码哈希）',
        columns: [
          { name: 'id', type: 'TEXT PRIMARY KEY', desc: '账号主键 ID（usr_xxx）' },
          { name: 'username', type: 'TEXT UNIQUE NOT NULL', desc: '归一化小写登录用户名' },
          { name: 'display_name', type: 'TEXT NOT NULL', desc: '界面展示昵称' },
          { name: 'role', type: 'TEXT NOT NULL', desc: '账号分级角色（主管理员 / member / guest）' },
          { name: 'password_scrypt', type: 'TEXT NOT NULL', desc: 'scrypt 密码哈希字符串' },
          { name: 'status', type: 'TEXT NOT NULL', desc: '启用状态（active / disabled）' },
          { name: 'allowed_workspaces_json', type: 'TEXT NOT NULL', desc: '授权工作区名称 JSON 数组' },
          { name: 'meta_json', type: 'TEXT NOT NULL', desc: '扩展偏好与元数据 JSON' },
          { name: 'created_at / updated_at', type: 'INTEGER NOT NULL', desc: '创建与更新毫秒时间戳' },
        ],
      },
      {
        name: 'auth_sessions',
        kind: 'sqlite',
        location: 'SQLite: auth_sessions',
        purpose: '网页端与 API 登录会话令牌表（只存 SHA-256 摘要，不落明文令牌）',
        columns: [
          { name: 'token_hash', type: 'TEXT PRIMARY KEY', desc: '登录令牌 SHA-256 十六进制摘要' },
          { name: 'user_id', type: 'TEXT NOT NULL', desc: '关联 users.id 外键' },
          { name: 'role', type: 'TEXT NOT NULL', desc: '会话签发角色快照' },
          { name: 'expires_at', type: 'INTEGER NOT NULL', desc: '过期失效毫秒时间戳' },
          { name: 'last_used_at', type: 'INTEGER NOT NULL', desc: '最近活跃时间' },
          { name: 'user_agent', type: 'TEXT NOT NULL', desc: '客户端 User-Agent 摘要' },
        ],
      },
      {
        name: 'config.yaml',
        kind: 'config',
        location: '<dataDir>/config.yaml',
        purpose: '系统核心运行时配置文件（端口、令牌、插件清单、机器人、模型供应商与通道）',
        columns: [
          { name: 'server', type: '{ host, port, token, worker_token }', desc: '监听绑定与管理/协同认证令牌' },
          { name: 'plugins[]', type: 'PluginMountConfig[]', desc: '启用插件列表及独立配置段' },
          { name: 'providers{}', type: 'Record<string, ProviderConfig>', desc: '上游模型协议、API 地址与脱敏密钥' },
          { name: 'bots[]', type: 'BotConfig[]', desc: '机器人角色、默认模型、系统提示词与工作区' },
          { name: 'channels.feishu', type: 'FeishuPluginConfig', desc: '飞书单/多应用凭据与白名单段' },
        ],
      },
      {
        name: 'version.json',
        kind: 'file',
        location: 'version.json',
        purpose: '应用主版本号与桌面壳版本号唯一真源声明文件（驱动增量热更与刷新检查）',
        columns: [
          { name: 'appVersion', type: 'string', desc: '后端与控制台前后端统一版本号' },
          { name: 'shellVersion', type: 'string', desc: '桌面端外框原生壳版本基线' },
          { name: 'version', type: 'string', desc: 'CLI /api/health 兼容版本号字段' },
        ],
      },
    ],
    types: [
      {
        name: 'JimuConfig',
        kind: 'interface',
        filePath: 'src/utils/Checks.ts',
        keyFields: ['server', 'storage', 'db', 'workspaces', 'providers', 'bots', 'plugins', 'channels'],
        purpose: '全系统一次性校验通过并供只读消费的全局运行配置快照',
      },
      {
        name: 'ServeOptions',
        kind: 'interface',
        filePath: 'src/utils/Checks.ts',
        keyFields: ['host', 'port', 'dataDirName', 'token', 'workerToken', 'configYaml'],
        purpose: 'CLI 参数与 config.yaml 合成后的 HTTP 服务启动选项',
      },
      {
        name: 'CreateAppOptions',
        kind: 'interface',
        filePath: 'src/Main.ts',
        keyFields: ['dataDir', 'configYaml', 'host', 'port', 'token', 'startHttp', 'plugins', 'argv'],
        purpose: 'createApp 总装容器的入口控制契约',
      },
      {
        name: 'JimuApp',
        kind: 'interface',
        filePath: 'src/Main.ts',
        keyFields: ['ctx: cordis.Context', 'server?: JimuHttpServer', 'close(): Promise<void>'],
        purpose: '装配完成返回的应用生命周期总控句柄',
      },
      {
        name: 'PluginStatus',
        kind: 'interface',
        filePath: 'src/Resources.ts',
        keyFields: ['name', 'state: ok | failed', 'error'],
        purpose: '记录每个内置插件的挂载状态与失败摘要',
      },
      {
        name: 'ChatRequest',
        kind: 'interface',
        filePath: 'src/Sessions.ts',
        keyFields: ['session', 'system', 'messages', 'tools', 'maxThinkingEffort'],
        purpose: 'session/before-model 串行关口流转的模型推理上下文对象',
      },
      {
        name: 'SessionRow',
        kind: 'interface',
        filePath: 'src/utils/SessionHelpers.ts',
        keyFields: ['id', 'botId', 'workspace', 'model', 'state', 'steps', 'messages', 'meta'],
        purpose: '核心内存会话状态机持有的单会话运行时数据结构',
      },
      {
        name: 'ToolSpec',
        kind: 'interface',
        filePath: 'src/Tools.ts',
        keyFields: ['name', 'description', 'inputSchema', 'requiresApproval', 'run'],
        purpose: '向大模型公开的工具元信息、JSON Schema 与安全执行体',
      },
      {
        name: 'ToolGate',
        kind: 'interface',
        filePath: 'src/Tools.ts',
        keyFields: ['session', 'call', 'approved', 'reason'],
        purpose: 'session/before-tool 安全拦截关口的审批控制对象',
      },
      {
        name: 'AuthContext',
        kind: 'interface',
        filePath: 'src/utils/Security.ts',
        keyFields: ['verified', 'isLocal', 'role', 'userId', 'username', 'allowedWorkspaces'],
        purpose: '经 verifyRequestAuth 解析的请求鉴权上下文（贯穿全路由）',
      },
      {
        name: 'UserRow',
        kind: 'interface',
        filePath: 'src/plugins/auth/Schema.ts',
        keyFields: ['id', 'username', 'displayName', 'role', 'passwordScrypt', 'status'],
        purpose: 'users 物理表强类型映射行记录',
      },
      {
        name: 'ApprovalRecord',
        kind: 'interface',
        filePath: 'src/plugins/security-gate/Approval.ts',
        keyFields: ['id', 'sessionId', 'toolName', 'status', 'riskLevel', 'decision', 'expiresAt'],
        purpose: '高危工具调用审批工单（含低思考预审结论与人工拍板状态）',
      },
      {
        name: 'DecisionJudgeResult',
        kind: 'interface',
        filePath: 'src/plugins/security-gate/Decision.ts',
        keyFields: ['verdict: pass | need_human | reject', 'riskLevel', 'reason'],
        purpose: '安全预审决策服务返回的风险分级判定结论',
      },
      {
        name: 'ProgramSnapshot',
        kind: 'interface',
        filePath: 'src/plugins/programs/index.ts',
        keyFields: ['name', 'mode', 'status', 'pid', 'healthUrl', 'windowMode'],
        purpose: '托管外部随从子程序（如视觉/记忆侧车）的运行状态快照',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'ctx.resources.config',
        type: 'JimuConfig',
        source: 'src/Resources.ts',
        defaultValue: '从 config.yaml 解析并补全默认值',
        desc: '当前生效的全局配置只读快照（热重载后广播替换）',
      },
      {
        key: 'ctx.resources.pluginStatus',
        type: 'PluginStatus[]',
        source: 'src/Main.ts',
        defaultValue: '[] -> 按拓扑顺序逐个写入 ok/failed',
        desc: '全部已挂载内置插件的健康状态明细表',
      },
      {
        key: 'server.boundPort / isListening',
        type: 'number / boolean',
        source: 'src/Server.ts',
        defaultValue: '30186 / true (启动后)',
        desc: 'Fastify HTTP 实例实际绑定端口与服务监听就绪标志',
      },
      {
        key: 'ctx.tools.toolSpecs',
        type: 'Map<string, ToolSpec>',
        source: 'src/Tools.ts',
        defaultValue: '内置与插件工具注册表',
        desc: '供模型每轮对话动态透出的可用工具定义与审批标记映射',
      },
      {
        key: 'ctx.sessions.activeRuns',
        type: 'Map<string, Session>',
        source: 'src/Sessions.ts',
        defaultValue: 'LRU 有界缓存 + running 状态会话',
        desc: '当前内存中活跃及最近访问过的会话状态机实例池',
      },
      {
        key: 'auth.sessionsCache',
        type: 'Map<string, CachedAuthEntry>',
        source: 'src/plugins/auth/index.ts',
        defaultValue: '按 token_hash 缓存登录会话',
        desc: '高频请求的认证缓存，避免每次请求重复检索 scrypt 与数据库',
      },
      {
        key: 'approval.records',
        type: 'Map<string, ApprovalRecord>',
        source: 'src/plugins/security-gate/Approval.ts',
        defaultValue: '空队列 -> 待审批/已决断工单',
        desc: '活跃高危工具审批挂起队列与超时定时器引用',
      },
    ],
  },

  feishu: {
    zoneId: 'feishu',
    pluginKey: 'feishu',
    roleSummary:
      '飞书多应用并发长连接通道插件：支持多 appId 独立 WebSocket 接入、TTL LRU 复合幂等去重、'
      + '防机器人自回环、一次性配对码认主、图片/文件安全落盘（32MB 上限）、合并转发/引用上下文展开、'
      + '输入态表情管理、channel/after-receive 串行路由，以及按来源 appId 防串号 + 4000 字节智能分段安全回发。',
    entryFiles: ['src/plugins/feishu/index.ts', 'src/plugins/feishu/Transport.ts'],
    functions: [
      {
        name: 'FeishuService.connect',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '() => Promise<void>',
        purpose: '并发连接全部 enabled=true 且凭证完整的应用长连接（WSClient 或注入 Transport）',
        linkedNodeId: 'msg-ingress',
      },
      {
        name: 'FeishuService.disconnect',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '() => Promise<void>',
        purpose: '断开全部活跃应用长连接并重置连通状态快照',
      },
      {
        name: 'FeishuService.reloadFromConfig',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '() => Promise<void>',
        purpose: '监听 config/reloaded 后热刷新多应用清单、白名单、主人名单并增量重连',
      },
      {
        name: 'FeishuService.handleInboundEvent',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(event: FeishuReceiveMessageEvent) => Promise<FeishuInboundResult>',
        purpose: '单入口受理飞书消息：去重锁、白名单、防自回环，同 chatId 串行队列及 /stop 优先通道',
        linkedNodeId: 'msg-ingress',
      },
      {
        name: 'FeishuService.processChatMessageLocked',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: LockedInboundProcessInput) => Promise<FeishuInboundResult>',
        purpose: '在会话串行队列内执行配对指令、媒体下载、引用展开并同步广播 channel/after-receive',
        linkedNodeId: 'msg-event-inbound',
      },
      {
        name: 'FeishuService.handleImmediateStopCommand',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: StopCommandInput) => Promise<FeishuInboundResult>',
        purpose: '绕过队列阻塞立即响应 /stop 停机指令，中止正在进行的模型推理或挂起转发',
      },
      {
        name: 'FeishuService.handleMessageRecalledEvent',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(event: FeishuMessageRecalledEvent) => Promise<FeishuMessageRecalledResult>',
        purpose: '响应飞书消息撤回事件，自动中止关联活跃推理会话防止浪费 Token',
      },
      {
        name: 'FeishuService.sendReply',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: SendReplyInput) => Promise<SendReplyResult>',
        purpose: '按 appId -> sessionToApp -> chatToApp 优先级防串号锁定应用并按 4000B UTF-8 分段回发',
        linkedNodeId: 'msg-egress',
      },
      {
        name: 'FeishuService.handleChannelSendEvent',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(rawPayload: unknown) => Promise<void>',
        purpose: '监听总线 channel/send 事件，完成表情撤回并按原通道原路异步送达回复',
        linkedNodeId: 'msg-event-send',
      },
      {
        name: 'FeishuService.sendFile',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: SendFeishuFileInput) => Promise<SendFeishuFileResult>',
        purpose: '经安全路径核验后上传图片/文档至飞书并向指定群聊或私聊发送附件消息',
      },
      {
        name: 'FeishuService.recallMessage',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: RecallMessageInput) => Promise<void>',
        purpose: '调用飞书撤回接口撤销指定应用发出的历史消息',
      },
      {
        name: 'FeishuService.createPairingCode',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(ttlMs?: number) => FeishuPairingCodeResult',
        purpose: '生成一次性 PAIR-XXXXXXXX 认主配对码，过期或核销后立即作废',
      },
      {
        name: 'FeishuService.getStatus',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '() => FeishuStatusSnapshot',
        purpose: '汇总各应用连接状态、已配对主人数与累计非重复消息数（绝不泄露 appSecret）',
      },
      {
        name: 'FeishuService.registerRoutes',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(server: JimuHttpServer) => void',
        purpose: '注册 /api/feishu/status、/pairing-code、/connect、/disconnect 与 /send 路由',
      },
      {
        name: 'FeishuService.downloadAndSaveMediaRefs',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: DownloadMediaInput) => Promise<FeishuInboundAttachment[]>',
        purpose: '按 32MB 上限流式下载入站图片/文件，计算 SHA-256 并安全落盘至 inbox 目录',
      },
      {
        name: 'FeishuService.expandMergeForwardText',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: ExpandForwardInput) => Promise<string>',
        purpose: '拉取合并转发消息子卡片树并展开拼接完整上下文文本',
      },
      {
        name: 'FeishuService.fetchQuotedParentContext',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input: FetchParentInput) => Promise<string | undefined>',
        purpose: '当用户引用回复历史消息时拉取被引用消息正文与发送者注入上下文',
      },
      {
        name: 'FeishuService.tryAddTypingReaction / withdrawPendingTypingForReply',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input) => Promise<void>',
        purpose: '在模型思考期间自动挂载 Typing 表情提示，回复就绪后自动清理撤回',
      },
      {
        name: 'FeishuService.getOrCreateChatSession / rotateChatSession',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(appId: string, chatId: string) => string',
        purpose: '按 `${appId}::${chatId}` 维护稳定会话映射，支持 /new 重开与磁盘原子持久化',
      },
      {
        name: 'FeishuService.resolveSendTargetApp / resolveInboundAppRuntime',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(input) => FeishuAppRuntime | undefined',
        purpose: '多应用严格隔离定位：显式 appId 优先，次选会话与聊天反向索引，杜绝跨应用串号',
        linkedNodeId: 'msg-egress',
      },
      {
        name: 'FeishuService.isMessageSeen / recordSeenMessage / pruneExpiredSeenMessages',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '(dedupKey: string, nowMs: number) => boolean | void',
        purpose: '维护 TTL 过期窗口（默认 600s）+ 2000 容量 LRU 复合去重集合防止飞书重推',
      },
      {
        name: 'FeishuService.registerFeishuTools / assertSessionAuthorizedForFeishuTool',
        filePath: 'src/plugins/feishu/index.ts',
        signature: '() => void / (session: Session) => Promise<void>',
        purpose: '向 ctx.tools 注册 feishu_recall 与 feishu_send_file 工具并限制仅允许主人会话调用',
      },
      {
        name: 'LarkSdkTransport',
        filePath: 'src/plugins/feishu/Transport.ts',
        signature:
          'class implements FeishuTransport (start / sendMessage / sendFile / addReaction / getMessage / stop)',
        purpose: '封装 @larksuiteoapi/node-sdk Client & WSClient，隔离底层长连接重连与多媒体资源下载',
        linkedNodeId: 'msg-ingress',
      },
      {
        name: 'parseFeishuMessageBody',
        filePath: 'src/plugins/feishu/Transport.ts',
        signature: '(input: ExtractMessageTextInput) => ParsedFeishuMessageBody',
        purpose: '统一解析飞书 text / post 富文本 / interactive 卡片 / image / file / audio / merge_forward 结构',
      },
      {
        name: 'extractFeishuMessageText',
        filePath: 'src/plugins/feishu/Transport.ts',
        signature: '(input: ExtractMessageTextInput) => string',
        purpose: '提取纯净文本正文并按群聊 @mention 列表清洗占位标签',
      },
      {
        name: 'splitTextByUtf8Bytes',
        filePath: 'src/plugins/feishu/Transport.ts',
        signature: '(input: SplitTextByBytesInput) => string[]',
        purpose: '按飞书 4000 UTF-8 字节上限智能在换行/句号/空白边界切分长回复，绝不拆碎双字节字符',
        linkedNodeId: 'msg-egress',
      },
      {
        name: 'sanitizeFeishuOutboundText / sanitizeSecretText',
        filePath: 'src/plugins/feishu/Transport.ts',
        signature: '(rawText: string, extraSecrets?: readonly string[]) => string',
        purpose: '对出站文本和错误信息执行敏感密钥（appSecret / Bearer / sk-）二次强制脱敏',
      },
    ],
    tables: [
      {
        name: 'chat-sessions.json',
        kind: 'file',
        location: '<dataDir>/channels/feishu/chat-sessions.json',
        purpose: '持久化每个飞书应用与聊天 ID 到 JimuBots 内部稳定会话 ID 的隔离映射',
        columns: [
          { name: 'key', type: '`${appId}::${chatId}`', desc: '飞书应用号与群聊/私聊复合主键（兼容历史裸键迁入）' },
          { name: 'sessionId', type: 'string (ses_feishu_*)', desc: '映射到的后台持久对话会话主键' },
        ],
      },
      {
        name: 'paired-owners.json',
        kind: 'file',
        location: '<dataDir>/channels/feishu/paired-owners.json',
        purpose: '持久化通过一次性 PAIR 配对码成功认主绑定的发送者 open_id 白名单',
        columns: [
          { name: 'openIds[]', type: 'string[]', desc: '已认证的拥有者/管理员 open_id 数组' },
          { name: 'updatedAt', type: 'number', desc: '最近绑定更新毫秒时间戳' },
        ],
      },
      {
        name: 'channels/feishu/inbox/*',
        kind: 'file',
        location: '<dataDir>/channels/feishu/inbox/YYYY-MM-DD/<safeName>',
        purpose: '飞书入站图片、音频、视频与文档安全沙箱落盘目录（单文件硬上限 32MB）',
        columns: [
          { name: 'safeName', type: 'string', desc: '经文件名清洗过滤后的安全存储文件名' },
          { name: 'sha256', type: 'string', desc: '落盘字节流的内容 SHA-256 校验摘要' },
          { name: 'relPath', type: 'string', desc: '相对数据根目录的可寻址 POSIX 路径' },
        ],
      },
      {
        name: 'seenMessageIds & inFlightMessageIds',
        kind: 'memory',
        location: 'FeishuService 内存去重集合',
        purpose: '双重并发与重放幂等去重表，阻止飞书长连接重推或并发推送触发两次机器人回复',
        columns: [
          { name: 'dedupKey', type: '`${appId}::${messageId}`', desc: '应用维度复合消息去重键' },
          { name: 'receivedAt', type: 'number (TTL 默认 600s)', desc: '首次受理毫秒时间戳（上限 2000 条 LRU）' },
        ],
      },
      {
        name: 'pendingTypingReactions',
        kind: 'memory',
        location: 'FeishuService 内存表情句柄缓存',
        purpose: '记录等待下游回复的表情回应句柄，并在回复或出错收尾时自动删除',
        columns: [
          { name: 'sessionId', type: 'string', desc: '关联会话主键（或 messageId）' },
          { name: 'appId / messageId / reactionId', type: 'string', desc: '撤回 Typing 表情所需的精确三元组' },
        ],
      },
      {
        name: 'config.yaml (channels.feishu)',
        kind: 'config',
        location: '<dataDir>/config.yaml -> channels.feishu',
        purpose: '飞书通道多应用配置、黑白名单与去重限长策略配置',
        columns: [
          { name: 'enabled / apps[]', type: 'boolean / FeishuAppConfigInput[]', desc: '启用开关与多应用凭证/绑定机器人清单' },
          { name: 'allowedOpenIds / ownerOpenIds', type: 'string[]', desc: '入站放行白名单与拥有者管理员 open_id 名单' },
          { name: 'dedupTtlMs / dedupMaxEntries', type: 'number (600000 / 2000)', desc: '幂等去重有效期与最大保留条数' },
          { name: 'maxReplyBytes', type: 'number (<= 4000)', desc: '单条回复消息安全分段 UTF-8 字节上限' },
        ],
      },
    ],
    types: [
      {
        name: 'FeishuPluginConfig',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['enabled', 'apps[]', 'appId', 'appSecret', 'botId', 'dedupTtlMs', 'dedupMaxEntries'],
        purpose: '支持单对象与 apps[] 多应用数组的飞书插件外部配置契约',
      },
      {
        name: 'NormalizedFeishuConfig',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['enabled', 'apps: NormalizedFeishuAppConfig[]', 'dedupTtlMs', 'maxReplyBytes'],
        purpose: '归一化且已补齐默认值的多应用汇总运行时配置',
      },
      {
        name: 'FeishuReceiveMessageEvent',
        kind: 'interface',
        filePath: 'src/plugins/feishu/Transport.ts',
        keyFields: ['appId', 'messageId', 'chatId', 'chatType', 'senderOpenId', 'messageType', 'content', 'parentId'],
        purpose: '底层长连接或测试传输桩抛出的原始入站消息事件结构',
      },
      {
        name: 'FeishuAfterReceiveEvent',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: [
          'channel',
          'appId',
          'chatId',
          'senderOpenId',
          'isOwner',
          'botId',
          'sessionId',
          'attachments',
          'handled',
        ],
        purpose: '通过去重后沿 channel/after-receive 广播给下游路由判别器的标准入站载荷',
      },
      {
        name: 'FeishuChannelSendPayload',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['channel: feishu', 'appId?', 'chatId?', 'sessionId?', 'replyToMessageId?', 'text'],
        purpose: '沿 channel/send 事件总线回发飞书消息的标准出站载荷',
      },
      {
        name: 'FeishuInboundAttachment',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['id', 'kind', 'fileKey', 'name', 'mimeType', 'sizeBytes', 'sha256', 'savedPath', 'relPath'],
        purpose: '安全下载落盘后透传给大模型与协同队列的多媒体附件描述对象',
      },
      {
        name: 'SendReplyInput',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['appId?', 'chatId', 'sessionId?', 'replyToMessageId?', 'text'],
        purpose: 'sendReply 防串号异步回信单对象入参',
      },
      {
        name: 'SendReplyResult',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['appId?', 'chatId', 'chunks[]', 'messageIds[]'],
        purpose: '分段投递完成后返回的真实飞书消息 ID 与分片回执',
      },
      {
        name: 'SendFeishuFileInput',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['appId?', 'chatId', 'filePath', 'fileName', 'buffer (<=32MB)', 'replyToMessageId?'],
        purpose: '主动向飞书群聊或私聊上传投递本地文件的安全入参',
      },
      {
        name: 'FeishuStatusSnapshot',
        kind: 'interface',
        filePath: 'src/plugins/feishu/index.ts',
        keyFields: ['enabled', 'connected', 'botId', 'activeChatCount', 'processedCount', 'pairedOwnerCount', 'apps[]'],
        purpose: 'GET /api/feishu/status 返回的脱敏多应用并发状态总览（零密钥）',
      },
      {
        name: 'FeishuTransport',
        kind: 'interface',
        filePath: 'src/plugins/feishu/Transport.ts',
        keyFields: [
          'start',
          'sendMessage',
          'sendFile',
          'addReaction',
          'deleteReaction',
          'recallMessage',
          'stop',
        ],
        purpose: '可替换的飞书长连接与 REST API 传输抽象契约（解耦真实 SDK 与集成单测）',
      },
      {
        name: 'ParsedFeishuMessageBody',
        kind: 'interface',
        filePath: 'src/plugins/feishu/Transport.ts',
        keyFields: ['text', 'mediaRefs: FeishuParsedMediaRef[]', 'mergeForward'],
        purpose: 'parseFeishuMessageBody 解析富文本/图片/文件/转发后的统一输出结构',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'runtimeConfig',
        type: 'NormalizedFeishuConfig',
        source: 'FeishuService',
        defaultValue: 'apps: [], dedupTtlMs: 600000, maxReplyBytes: 4000',
        desc: '当前生效的归一化多应用与去重限长策略快照',
      },
      {
        key: 'appRuntimes / appRuntimeById',
        type: 'FeishuAppRuntime[] / Map<string, FeishuAppRuntime>',
        source: 'FeishuService',
        defaultValue: '每个配置应用对应独立运行槽位',
        desc: '各飞书应用的独立长连接状态、绑定 botId 与消息处理计数',
      },
      {
        key: 'seenMessageIds / inFlightMessageIds',
        type: 'Map<string, number> / Set<string>',
        source: 'FeishuService',
        defaultValue: 'size=0 (定时清理 + 2000 LRU 上限)',
        desc: '当前已受理与正在处理中的 `${appId}::${messageId}` 去重防重集合',
      },
      {
        key: 'chatSessions / sessionToApp / chatToApp',
        type: 'Map<string, string>',
        source: 'FeishuService',
        defaultValue: '启动从 chat-sessions.json 恢复',
        desc: '多应用会话与聊天双向路由索引（防止跨应用回复串号）',
      },
      {
        key: 'activeChatRuns / activeRunsByMessageId',
        type: 'Map<string, FeishuActiveRunEntry>',
        source: 'FeishuService',
        defaultValue: 'size=0 (仅推理执行期间登记)',
        desc: '正在执行中的对话句柄（供 /stop 指令与消息撤回事件秒级中止）',
      },
      {
        key: 'pairedOwnerOpenIds & activePairingCode',
        type: 'Set<string> & { code, expiresAt }?',
        source: 'FeishuService',
        defaultValue: '从 paired-owners.json 加载',
        desc: '一次性配对码认证后的主人名单与当前未核销配对码状态',
      },
      {
        key: 'pendingTypingReactions',
        type: 'Map<string, TypingReactionEntry>',
        source: 'FeishuService',
        defaultValue: 'size=0',
        desc: '挂起等待撤回的“正在输入/思考”飞书表情句柄表',
      },
    ],
  },

  'agent-core': {
    zoneId: 'agent-core',
    pluginKey: 'agent-core',
    roleSummary:
      '智能体执行核心插件：管理机器人动态注册、单会话严格串行队列、前台思考强度上限护栏、'
      + 'Prompt 分区上下文预算裁剪与摘要压缩（ContextFit）、基因与技能加载（Genes）、'
      + '多供应商模型流式推理与冷却熔断回退（ModelPi）及父子受控子会话派生（SubSessions）。',
    entryFiles: [
      'src/plugins/agent-core/index.ts',
      'src/plugins/agent-core/Bots.ts',
      'src/plugins/agent-core/BotsSchema.ts',
      'src/plugins/agent-core/ModelPi.ts',
      'src/plugins/agent-core/ContextFit.ts',
      'src/plugins/agent-core/Genes.ts',
      'src/plugins/agent-core/SubSessions.ts',
    ],
    functions: [
      {
        name: 'BotsService.receiveMessage',
        filePath: 'src/plugins/agent-core/Bots.ts',
        signature: '(input: ReceiveMessageInput) => Promise<ReceiveMessageResult>',
        purpose: '按 sessionId 进入串行队列推进本轮模型推理、工具循环并持久化消息结果',
        linkedNodeId: 'msg-bots-model',
      },
      {
        name: 'BotsService.spawnBackgroundSession',
        filePath: 'src/plugins/agent-core/Bots.ts',
        signature: '(input: SpawnBackgroundSessionInput) => Promise<SpawnBackgroundSessionResult>',
        purpose: '从源会话派生独立后台子会话执行定时巡检或蜂群子任务，不阻塞前台秒回',
      },
      {
        name: 'BotsService.forkSession',
        filePath: 'src/plugins/agent-core/Bots.ts',
        signature: '(input: ForkSessionInput) => Promise<ForkSessionResult>',
        purpose: '支持按可寻址 turnNodeId 历史锚点分叉新会话并保持谱系可溯源',
      },
      {
        name: 'BotsService.writeSessionMarkdownDualLogSafe',
        filePath: 'src/plugins/agent-core/Bots.ts',
        signature: '(input: DualLogWriteInput) => void',
        purpose: '同步将脱敏后的对话轮次追加落盘到可读 Markdown 双轨归档文件中',
        linkedNodeId: 'trace-span-duallog',
      },
      {
        name: 'parseInlineTraceDebugTag',
        filePath: 'src/plugins/agent-core/Bots.ts',
        signature: '(rawText: string) => ParsedTraceDebugTag',
        purpose: '识别并剥离用户消息中的 #debug/#DEBUG/#调试 按需录制开关（避开代码块/URL）',
      },
      {
        name: 'ModelPiService.handleBeforeModel',
        filePath: 'src/plugins/agent-core/ModelPi.ts',
        signature: '(req: ChatRequest) => Promise<void>',
        purpose: '响应 session/before-model：多协议流式推理、Token 用量统计与冷却备用切换',
        linkedNodeId: 'msg-bots-model',
      },
      {
        name: 'ModelPiService.getModelHealthSnapshot',
        filePath: 'src/plugins/agent-core/ModelPi.ts',
        signature: '() => ModelHealthSnapshot',
        purpose: '返回全平台模型健康态、熔断冷却倒计时与实时 Token 用量汇总',
      },
      {
        name: 'ContextFitService.assemblePrompt',
        filePath: 'src/plugins/agent-core/ContextFit.ts',
        signature: '(input: AssemblePromptInput) => AssemblePromptResult',
        purpose: '按静态指纹复用与动态尾注入原则拼装提示词以最大化前缀 KV 缓存命中',
      },
      {
        name: 'ContextFitService.fitAndCompactionPlan',
        filePath: 'src/plugins/agent-core/ContextFit.ts',
        signature: '(input: FitAndCompactionInput) => FitAndCompactionResult',
        purpose: '根据窗口预算自动裁剪旧消息或生成上下文压缩计划防止超长溢出',
      },
      {
        name: 'GenesService.loadBotGenes',
        filePath: 'src/plugins/agent-core/Genes.ts',
        signature: '(input?: LoadBotGenesInput) => BotGenePromptBundle',
        purpose: '加载机器人工作区下的 SOUL/SOULS/SKILLS/AGENTS 基因文件与渐进式技能目录',
      },
      {
        name: 'SubSessionsService.spawnSubSession',
        filePath: 'src/plugins/agent-core/SubSessions.ts',
        signature: '(input: SpawnSubSessionInput) => Promise<SpawnSubSessionResult>',
        purpose: '派生可观测受限子代理会话（spawn_subagent / list_subsessions 工具底座）',
      },
    ],
    tables: [
      {
        name: 'sessions',
        kind: 'sqlite',
        location: 'SQLite: sessions',
        purpose: '全局会话主表：记录前台、后台与受限访客会话的生命周期、轨迹、分叉锚点与元数据',
        columns: [
          { name: 'id', type: 'TEXT PRIMARY KEY', desc: '会话主键（如 ses_web_* / ses_feishu_*）' },
          { name: 'bot_id / bot_name', type: 'TEXT NOT NULL', desc: '归属机器人 ID 与展示名称' },
          { name: 'workspace / model', type: 'TEXT NOT NULL', desc: '绑定授权工作区与模型标识' },
          { name: 'state / steps', type: 'TEXT / INTEGER', desc: '当前状态与累计模型推理步数' },
          { name: 'kind', type: 'TEXT NOT NULL', desc: 'front 前台 / background 后台 / guest 访客' },
          { name: 'origin_session_id / fork_from_node_id', type: 'TEXT NOT NULL', desc: '分叉溯源父会话与锚点节点' },
          { name: 'task_id', type: 'TEXT NOT NULL', desc: '可选关联任务主键' },
          { name: 'transcript_json / meta_json', type: 'TEXT NOT NULL', desc: '完整多轮对话轨迹与扩展元数据' },
        ],
      },
      {
        name: 'messages',
        kind: 'sqlite',
        location: 'SQLite: messages',
        purpose: '单轮问答明细表：保留入站原文、最终回复、工具调用记录与可寻址 turnNodeId',
        columns: [
          { name: 'id', type: 'TEXT PRIMARY KEY', desc: '消息轮次主键' },
          { name: 'session_id', type: 'TEXT NOT NULL', desc: '所属会话 ID' },
          { name: 'sender / workspace', type: 'TEXT NOT NULL', desc: '发送方渠道标识与轮次工作区' },
          { name: 'text / reply', type: 'TEXT NOT NULL', desc: '用户入站正文与最终机器人回复' },
          { name: 'status', type: 'TEXT NOT NULL', desc: 'pending / done / stopped / failed' },
          { name: 'tool_records_json', type: 'TEXT NOT NULL', desc: '本轮工具调用参数与脱敏结果 JSON' },
          { name: 'turn_node_id', type: 'TEXT NOT NULL', desc: '供精确历史分叉使用的节点 ID' },
        ],
      },
    ],
    types: [
      {
        name: 'ReceiveMessageInput',
        kind: 'interface',
        filePath: 'src/plugins/agent-core/Bots.ts',
        keyFields: [
          'text',
          'bot',
          'sender',
          'workspace',
          'sessionId',
          'kind',
          'thinkingEffort',
          'attachments',
          'debug',
        ],
        purpose: '对话入站统一数据结构（附带前后台思考强度封顶护栏与调试开关）',
      },
      {
        name: 'ReceiveMessageResult',
        kind: 'interface',
        filePath: 'src/plugins/agent-core/Bots.ts',
        keyFields: ['sessionId', 'messageId', 'turnNodeId', 'state', 'steps', 'reply', 'toolRecords'],
        purpose: '单轮推理结束后返还给网页/飞书渠道的完整执行结果',
      },
      {
        name: 'BotProfile',
        kind: 'interface',
        filePath: 'src/plugins/agent-core/Bots.ts',
        keyFields: ['id', 'name', 'model', 'workspace', 'fallbackModels'],
        purpose: '前端展示与路由选择使用的动态机器人摘要配置',
      },
      {
        name: 'ModelHealthEntry',
        kind: 'interface',
        filePath: 'src/plugins/agent-core/ModelPi.ts',
        keyFields: ['modelKey', 'state: healthy | cooldown', 'cooldownUntilMs', 'totalTokens', 'lastError'],
        purpose: '单个可用模型及备用模型的实时健康冷却与用量指标',
      },
      {
        name: 'FitAndCompactionResult',
        kind: 'interface',
        filePath: 'src/plugins/agent-core/ContextFit.ts',
        keyFields: ['fittedMessages', 'estimatedTokens', 'compactedCount', 'preservedIndices'],
        purpose: '上下文裁剪与自动摘要压缩策略输出清单',
      },
      {
        name: 'BotGenePromptBundle',
        kind: 'interface',
        filePath: 'src/plugins/agent-core/Genes.ts',
        keyFields: ['systemPrompt', 'skills[]', 'geneRevision'],
        purpose: '从机器人工作区装配好的基因提示词与技能清单包',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'BotsService.sessionQueue',
        type: 'SerialKeyQueue',
        source: 'src/plugins/agent-core/Bots.ts',
        defaultValue: '按 sessionId 严格串行互斥队列',
        desc: '确保同一会话绝不并发乱序执行推理',
      },
      {
        key: 'BotsService.activeRuns',
        type: 'Map<string, AbortController>',
        source: 'src/plugins/agent-core/Bots.ts',
        defaultValue: 'size=0',
        desc: '正在推理的会话中止控制器索引（支持 /stop 与界面一键停机）',
      },
      {
        key: 'ModelPiService.modelCooldowns',
        type: 'Map<string, CooldownState>',
        source: 'src/plugins/agent-core/ModelPi.ts',
        defaultValue: '健康态（无熔断模型）',
        desc: '上游 429/5xx 触发的指数退避熔断记录与备用回退状态',
      },
    ],
  },

  collab: {
    zoneId: 'collab',
    pluginKey: 'collab (relay / swarm / fast-decision / personas)',
    roleSummary:
      '多体协同与极速决策插件：负责渠道入站前缀直通与跨机中继队列（Relay）、蜂群并发调度与工作区读写锁+定时巡检节拍器'
      + '（Swarm）、无状态 S0→S1→S2 网页单步决策（FastDecision）及无状态四角色并发方案评审（Personas）。',
    entryFiles: [
      'src/plugins/collab/index.ts',
      'src/plugins/collab/Relay.ts',
      'src/plugins/collab/RelaySchema.ts',
      'src/plugins/collab/Swarm.ts',
      'src/plugins/collab/SwarmSchema.ts',
      'src/plugins/collab/FastDecision.ts',
      'src/plugins/collab/Personas.ts',
    ],
    functions: [
      {
        name: 'RelayService.handleFeishuAfterReceive',
        filePath: 'src/plugins/collab/Relay.ts',
        signature: '(rawEvent: unknown) => Promise<void>',
        purpose: '在 channel/after-receive 关口判别前缀直通、独占 Bot 或协同中继规则',
        linkedNodeId: 'msg-route-relay',
      },
      {
        name: 'RelayService.enqueueInbound / pollInbox / replyMessage',
        filePath: 'src/plugins/collab/Relay.ts',
        signature: '(input) => Promise<RelayMessageRecord | PollInboxResult>',
        purpose: '远端协同节点的标准收件箱入队、心跳租约拉取与原路安全回信投递',
      },
      {
        name: 'RelayService.tryDispatchWebMention',
        filePath: 'src/plugins/collab/Relay.ts',
        signature: '(input: DispatchWebMentionInput) => Promise<DispatchWebMentionResult | undefined>',
        purpose: '支持网页聊天框输入前缀指令直接转发给注册的外部协作者处理',
      },
      {
        name: 'SwarmService.startPatrolTimerIfConfigured',
        filePath: 'src/plugins/collab/Swarm.ts',
        signature: '() => void',
        purpose: '按 patrolIntervalMs 启动周期巡检节拍器并内置 patrolTimerRunning 防重叠锁',
        linkedNodeId: 'patrol-timer',
      },
      {
        name: 'SwarmService.runPatrolTick',
        filePath: 'src/plugins/collab/Swarm.ts',
        signature: '(input?: RunPatrolTickInput) => Promise<RunPatrolTickResult>',
        purpose: '执行纯代码零费用预筛到期任务、抢占工作区写锁派单并广播 patrol-dispatched',
        linkedNodeId: 'patrol-event-tick',
      },
      {
        name: 'SwarmService.spawnBatch / waitBatch / abortBatch',
        filePath: 'src/plugins/collab/Swarm.ts',
        signature: '(input) => Promise<SwarmBatchRecord>',
        purpose: '蜂群多成员并发扇出派生、栅栏汇合等待与全批次级联中止',
      },
      {
        name: 'SwarmService.getActiveWorkspaceLocks',
        filePath: 'src/plugins/collab/Swarm.ts',
        signature: '(input?: GetWorkspaceLocksInput) => WorkspaceLockSnapshot[]',
        purpose: '实时盘点当前持有工作区 readonly/write 互斥锁的后台任务明细',
        linkedNodeId: 'patrol-action-plan',
      },
      {
        name: 'distillCompactDomSnapshot',
        filePath: 'src/plugins/collab/FastDecision.ts',
        signature: '(input: DistillCompactDomInput) => DistilledCompactDomSnapshot',
        purpose: '将网页 DOM 裁剪蒸馏为 <=80 个高信息交互节点并做防提示注入与凭据清洗',
        linkedNodeId: 'msg-fast-decision',
      },
      {
        name: 'FastDecisionService.decide',
        filePath: 'src/plugins/collab/FastDecision.ts',
        signature: '(input: FastWebDecideInput) => Promise<FastWebDecideResult>',
        purpose: '无状态 S0→S1→S2 极速网页单步决策，零工具零落库直接返回白名单 targetId',
        linkedNodeId: 'msg-fast-decision',
      },
      {
        name: 'PersonasService.reviewSnapshot',
        filePath: 'src/plugins/collab/Personas.ts',
        signature: '(input: ReviewSnapshotInput) => Promise<PersonasReviewResult>',
        purpose: '并发调度架构/安全/产品/测试四角色评审脱敏快照，零写工具零会话污染',
        linkedNodeId: 'patrol-personas-review',
      },
      {
        name: 'listBuiltinPersonas',
        filePath: 'src/plugins/collab/Personas.ts',
        signature: '() => PersonaSummary[]',
        purpose: '列出内置开源多角色评审模板与默认提示词摘要',
      },
    ],
    tables: [
      {
        name: 'relay_workers',
        kind: 'sqlite',
        location: 'SQLite: relay_workers',
        purpose: '协同中继在线工作节点登记与租约心跳状态表',
        columns: [
          { name: 'worker_id', type: 'TEXT PRIMARY KEY', desc: '协同节点唯一 ID' },
          { name: 'display_name / capabilities', type: 'TEXT NOT NULL', desc: '节点展示名称与能力标签 JSON' },
          { name: 'status / lease_ttl_ms', type: 'TEXT / INTEGER', desc: 'online/stale/offline 与租约有效期' },
          { name: 'last_heartbeat_at', type: 'INTEGER NOT NULL', desc: '最近一次心跳续期时间戳' },
        ],
      },
      {
        name: 'relay_messages',
        kind: 'sqlite',
        location: 'SQLite: relay_messages',
        purpose: '跨端协同转发与回信队列持久化表（严格 maxHops=1 防环形转发死循环）',
        columns: [
          { name: 'id', type: 'INTEGER PRIMARY KEY', desc: '全局自增协同消息 ID' },
          { name: 'direction / from_worker / to_worker', type: 'TEXT NOT NULL', desc: 'inbound/peer/outbound 与两端 ID' },
          { name: 'session_id / task_id / hop_count', type: 'TEXT / INTEGER', desc: '关联会话/任务与防环跳数' },
          { name: 'state / text / reply_text', type: 'TEXT', desc: 'pending/replied/closed 与脱敏正文' },
        ],
      },
      {
        name: 'swarm_batches & swarm_members',
        kind: 'sqlite',
        location: 'SQLite: swarm_batches / swarm_members',
        purpose: '蜂群多成员并发执行批次与各子成员执行结果落库表',
        columns: [
          { name: 'id / parent_session_id', type: 'TEXT PRIMARY KEY', desc: '批次/成员 ID 与父会话引用' },
          { name: 'status / lock_mode', type: 'TEXT NOT NULL', desc: '执行状态与工作区读写锁模式（readonly/write）' },
          { name: 'child_session_id / task_id', type: 'TEXT', desc: '派生出的后台子会话与关联任务' },
        ],
      },
    ],
    types: [
      {
        name: 'RelayPluginConfig',
        kind: 'interface',
        filePath: 'src/plugins/collab/Relay.ts',
        keyFields: ['helpers[]', 'exclusiveBots[]', 'ownerP2pDirect', 'feishuRelayMode'],
        purpose: '飞书协同前缀直通、独占机器人与主人直连路由规则配置',
      },
      {
        name: 'WorkspaceLockSnapshot',
        kind: 'interface',
        filePath: 'src/plugins/collab/Swarm.ts',
        keyFields: ['lockId', 'workspace', 'lockMode', 'batchId', 'workerName', 'childSessionId'],
        purpose: '工作区读写互斥锁快照结构（写锁冲突返回 409）',
      },
      {
        name: 'PatrolDispatchItem',
        kind: 'interface',
        filePath: 'src/plugins/collab/Swarm.ts',
        keyFields: ['taskId', 'outcome', 'childSessionId', 'reason'],
        purpose: '单轮巡检对每个候选任务认领与派单结果明细',
      },
      {
        name: 'FastWebDecideInput / Result',
        kind: 'interface',
        filePath: 'src/plugins/collab/FastDecision.ts',
        keyFields: ['goal', 'snapshot', 'layer: S0|S1|S2_RECOMMENDED', 'action', 'targetId', 'fallbackReason'],
        purpose: '极速网页单步决策引擎标准入参与返回结构',
      },
      {
        name: 'PersonasReviewResult',
        kind: 'interface',
        filePath: 'src/plugins/collab/Personas.ts',
        keyFields: ['status', 'verdict: PASS|PASS_WITH_WARNINGS|BLOCK', 'roles[]', 'findings[]'],
        purpose: '多角色并发评审聚合报告与 P0-P2 发现清单',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'SwarmService.patrolTimerRunning',
        type: 'boolean',
        source: 'src/plugins/collab/Swarm.ts',
        defaultValue: 'false',
        desc: '防止上一轮巡检尚未收尾时定时器重入踩踏的重入防护开关',
      },
      {
        key: 'SwarmService.workspaceLocks',
        type: 'Map<string, ActiveWorkspaceLock>',
        source: 'src/plugins/collab/Swarm.ts',
        defaultValue: '空锁表',
        desc: '内存中实时生效的工作区读写/独占写锁状态机',
      },
      {
        key: 'RelayService.feishuRelayModeByChat',
        type: 'Map<string, FeishuRelayMode>',
        source: 'src/plugins/collab/Relay.ts',
        defaultValue: 'auto',
        desc: '各飞书聊天的动态转发模式覆写状态（auto / on / off）',
      },
    ],
  },

  ctlist: {
    zoneId: 'ctlist',
    pluginKey: 'ctlist (tasks + checklist)',
    roleSummary:
      '统一任务控制面与积木决策中心插件：在 SQLite 单表 tasks 上收编个人工作清单、AI 自动巡检任务池、'
      + 'humanOnly 人类专属硬锁与占坑互斥锁；同时通过 ChecklistService 持久化决策拍板卡并广播状态事件。',
    entryFiles: [
      'src/plugins/ctlist/index.ts',
      'src/plugins/ctlist/Tasks.ts',
      'src/plugins/ctlist/TasksSchema.ts',
      'src/plugins/ctlist/Checklist.ts',
      'src/plugins/ctlist/ChecklistTools.ts',
    ],
    functions: [
      {
        name: 'TasksService.findDuePatrolCandidates',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        signature: '(input?: FindDuePatrolCandidatesInput) => Promise<TaskRecord[]>',
        purpose: '零费用纯代码预筛到期自动任务池，硬锁拦截 humanOnly 与非 bot 任务',
        linkedNodeId: 'patrol-scan-pool',
      },
      {
        name: 'TasksService.claimTask',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        signature: '(input: ClaimTaskInput) => Promise<TaskRecord>',
        purpose: '认领自动任务并校验 lockTags 占坑互斥锁，锁冲突严格抛 409',
        linkedNodeId: 'patrol-claim-decide',
      },
      {
        name: 'TasksService.releaseLock',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        signature: '(input: ReleaseLockInput) => Promise<TaskRecord>',
        purpose: '任务收敛或出错后释放互斥锁标签并更新结果摘要与完成态',
      },
      {
        name: 'TasksService.createTask / updateTask / appendReply',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        signature: '(input) => Promise<TaskRecord | AppendTaskReplyResult>',
        purpose: '任务新建、状态迁移与原子事务追加协同跟帖（根治并发覆写 meta 竞态）',
      },
      {
        name: 'TasksService.upsertTaskBySourceRef',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        signature: '(input: UpsertTaskBySourceRefInput) => Promise<UpsertTaskBySourceRefResult>',
        purpose: '按幂等 sourceRef 同步更新外源任务，避免巡检重复建单',
      },
      {
        name: 'ChecklistService.createDecision / resolveDecision',
        filePath: 'src/plugins/ctlist/Checklist.ts',
        signature: '(input) => Promise<CreateDecisionResult | ResolveDecisionResult>',
        purpose: '原子落盘带推荐选项的人工拍板决策卡并广播 ctlist/decision-created 事件',
        linkedNodeId: 'patrol-event-decision',
      },
      {
        name: 'ChecklistService.listItems / createBlock / reviewBlock',
        filePath: 'src/plugins/ctlist/Checklist.ts',
        signature: '(input) => ChecklistItem[] | ChecklistBlockMutationResult',
        purpose: '维护清单卡片块树、知识库引用块（kb-ref）与人工/AI 审阅标记',
      },
      {
        name: 'mountChecklistTools',
        filePath: 'src/plugins/ctlist/ChecklistTools.ts',
        signature: '(input: MountChecklistToolsInput) => void',
        purpose: '向 AI 会话暴露安全的任务查询、创建待办与提交决策卡工具（受 humanOnly 约束）',
      },
    ],
    tables: [
      {
        name: 'tasks',
        kind: 'sqlite',
        location: 'SQLite: tasks',
        purpose: '统一任务控制面主表（同时承载人类工作清单与 AI 自动巡检队列）',
        columns: [
          { name: 'id / title / description', type: 'TEXT PRIMARY KEY', desc: '任务主键、标题与富文本方案简报' },
          { name: 'status / priority', type: 'TEXT / INTEGER', desc: 'inbox/todo/doing/blocked/done 与 P0-P3' },
          { name: 'executor / patrol', type: 'TEXT NOT NULL', desc: 'human|bot 与 none|watch|auto 策略' },
          { name: 'human_only', type: 'INTEGER (0 | 1)', desc: '人类专属硬锁标志，1 时严禁 AI 改动或执行' },
          { name: 'lock_tags_json / tags_json', type: 'TEXT NOT NULL', desc: '占坑互斥锁标签与分类标签 JSON' },
          { name: 'due_at / remind_at', type: 'INTEGER | NULL', desc: '截止与巡检到期毫秒时间戳' },
          { name: 'target_agent / links_json / meta_json', type: 'TEXT NOT NULL', desc: '目标协作者、外链与跟帖扩展' },
        ],
      },
      {
        name: 'checklist/items.json',
        kind: 'file',
        location: '<dataDir>/checklist/items.json',
        purpose: '原子持久化的积木清单项目与人工拍板决策卡仓储文件',
        columns: [
          { name: 'items[]', type: 'ChecklistItem[]', desc: '包含 blocks、claims、auction 与 decision 对象' },
          { name: 'decision.status', type: "'pending' | 'resolved'", desc: '人工待拍板与已选定结论状态' },
        ],
      },
    ],
    types: [
      {
        name: 'TaskRecord',
        kind: 'interface',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        keyFields: ['id', 'title', 'status', 'priority', 'executor', 'patrol', 'humanOnly', 'lockTags', 'links'],
        purpose: '前后端 REST API 与巡检逻辑共用的统一任务记录结构',
      },
      {
        name: 'CreateTaskInput',
        kind: 'interface',
        filePath: 'src/plugins/ctlist/Tasks.ts',
        keyFields: ['title', 'description', 'executor', 'patrol', 'priority', 'tags', 'lockTags', 'actor'],
        purpose: 'POST ./api/tasks 创建任务（包含架构画布一键派发）的标准入参',
      },
      {
        name: 'DecisionCardRecord',
        kind: 'interface',
        filePath: 'src/plugins/ctlist/Checklist.ts',
        keyFields: ['itemId', 'title', 'question', 'options[]', 'recommendedOptionId', 'status'],
        purpose: '人工拍板中心展示的高可读结构化决策卡片记录',
      },
      {
        name: 'ChecklistDecisionCreatedEvent',
        kind: 'interface',
        filePath: 'src/plugins/ctlist/Checklist.ts',
        keyFields: ['itemId', 'decision: DecisionCardRecord', 'createdAt'],
        purpose: 'ctlist/decision-created 总线广播事件载荷，驱动通知与闭环解锁',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'TasksService.mutex',
        type: '串行队列锁',
        source: 'src/plugins/ctlist/Tasks.ts',
        defaultValue: '空闲',
        desc: '保护 claimTask / releaseLock 与跟帖写入的原子互斥控制',
      },
      {
        key: 'ChecklistService.pendingDecisionCount',
        type: 'number',
        source: 'src/plugins/ctlist/Checklist.ts',
        defaultValue: '启动从 items.json 统计',
        desc: '当前等待管理员人工拍板的决策卡片数量',
      },
    ],
  },

  'memory-kb': {
    zoneId: 'memory-kb',
    pluginKey: 'memory + knowledge',
    roleSummary:
      '持久记忆与知识图谱双插件分区：MemoryService 提供跨会话语义记忆存储、敏感信息脱敏、'
      + 'JimuMem 向量图谱侧车探测以及 FTS5/LIKE 自动降级检索；Knowledge 模块提供磁盘 Markdown 主体'
      + '存储与独立 kb_links 边表维护 [[双链]] 与 kb/ctlist/mem 三栏 URN 双向引用图谱。',
    entryFiles: [
      'src/plugins/memory/index.ts',
      'src/plugins/memory/JimuMemClient.ts',
      'src/plugins/memory/Schema.ts',
      'src/plugins/knowledge/index.ts',
      'src/plugins/knowledge/BacklinkIndex.ts',
      'src/plugins/knowledge/MarkdownDocStore.ts',
    ],
    functions: [
      {
        name: 'MemoryService.put / search / get / invalidate',
        filePath: 'src/plugins/memory/index.ts',
        signature: '(input) => Promise<MemoryPutResult | MemorySearchResult>',
        purpose: '统一记忆读写与逻辑失效（带密钥脱敏、范围隔离与 JimuMem/FTS5 自动引擎选择）',
      },
      {
        name: 'JimuMemClient.probeHealth / ingestDocs / search',
        filePath: 'src/plugins/memory/JimuMemClient.ts',
        signature: '(input) => Promise<JimuMemProbeResult | unknown>',
        purpose: '安全探测本机 JimuMem 服务执行向量图谱多跳检索，离线自动无感降级',
        linkedNodeId: 'msg-jimumem-client',
      },
      {
        name: 'normalizeAndValidateJimuMemUrl',
        filePath: 'src/plugins/memory/JimuMemClient.ts',
        signature: '(input) => string',
        purpose: '严格锁定 JimuMem 记忆服务地址为受信任本机回环，阻断外联风险',
        linkedNodeId: 'msg-jimumem-client',
      },
      {
        name: 'BacklinkIndex.syncDocLinks / getDocLinks',
        filePath: 'src/plugins/knowledge/BacklinkIndex.ts',
        signature: '(input: SyncDocLinksInput | GetDocLinksInput) => number | DocLinksQueryResult',
        purpose: '零旧表迁表同步并检索文档出链、反链与三栏 URN 引用（按角色隐私过滤）',
        linkedNodeId: 'kb-backlink-index',
      },
      {
        name: 'parseMarkdownWikiLinks',
        filePath: 'src/plugins/knowledge/BacklinkIndex.ts',
        signature: '(input: ParseMarkdownWikiLinksInput) => ParsedWikiLink[]',
        purpose: '精准扫描 Markdown 中的 [[双链]] 与 jimu:// 协议，自动跳过代码块',
        linkedNodeId: 'kb-backlink-index',
      },
      {
        name: 'MarkdownDocStore.writeDocAtomicSync / readDocVerifiedSync',
        filePath: 'src/plugins/knowledge/MarkdownDocStore.ts',
        signature: '(input) => MarkdownWriteResult | MarkdownReadResult',
        purpose: '原子落盘 Markdown 知识正文并以 SHA-256 校验完整性防止篡改与损毁',
      },
    ],
    tables: [
      {
        name: 'memory_docs & memory_doc_tags',
        kind: 'sqlite',
        location: 'SQLite: memory_docs / memory_doc_tags / memory_docs_fts',
        purpose: '本地持久化记忆正文、标签倒排索引及 FTS5 全文降级检索虚表',
        columns: [
          { name: 'doc_id', type: 'TEXT PRIMARY KEY', desc: '显式归档记忆键（如 proj/jimubots/arch）' },
          { name: 'scope / status / version', type: 'TEXT / INTEGER', desc: '隔离域、active/invalidated 与版本号' },
          { name: 'title / content / tags', type: 'TEXT NOT NULL', desc: '已脱敏标题、正文与标签 JSON' },
        ],
      },
      {
        name: 'kb_links',
        kind: 'sqlite',
        location: 'SQLite: kb_links',
        purpose: '独立双向链接有向边表（联通知识文档、清单任务与记忆条目三栏 URN）',
        columns: [
          { name: 'id', type: 'INTEGER PRIMARY KEY', desc: '自增边记录 ID' },
          { name: 'src_urn / dst_urn', type: 'TEXT NOT NULL', desc: '起止 URN（jimu://kb|ctlist|mem/<id>）' },
          { name: 'raw_target / link_type / anchor', type: 'TEXT NOT NULL', desc: '原始双链文本、类型与锚点' },
        ],
      },
      {
        name: 'knowledge/docs/*.md',
        kind: 'file',
        location: '<dataDir>/knowledge/docs/<docId>.md',
        purpose: '磁盘独立存放的 Markdown 知识库文档文件（支持双向校验）',
        columns: [
          { name: 'docId.md', type: 'UTF-8 Markdown', desc: '经安全路径核验的文档正文文件' },
        ],
      },
    ],
    types: [
      {
        name: 'MemoryDocument / MemorySearchResult',
        kind: 'interface',
        filePath: 'src/plugins/memory/index.ts',
        keyFields: ['docId', 'scope', 'title', 'content', 'tags[]', 'engine: vgr|fts5|like', 'degraded', 'hits[]'],
        purpose: '记忆检索服务标准结果与降级指示信息',
      },
      {
        name: 'ParsedJimuMemHit',
        kind: 'interface',
        filePath: 'src/plugins/memory/JimuMemClient.ts',
        keyFields: ['docId', 'score', 'snippet', 'entities[]', 'hops'],
        purpose: '经过凭据脱敏与格式归一化的向量图谱检索命中条目',
      },
      {
        name: 'DocLinksQueryResult',
        kind: 'interface',
        filePath: 'src/plugins/knowledge/BacklinkIndex.ts',
        keyFields: ['outbound[]', 'backlinks[]', 'unresolved[]'],
        purpose: '单篇文档的出链、被谁引用反链与待创建死链集合',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'MemoryService.vgrStatus',
        type: 'VgrStatusSnapshot',
        source: 'src/plugins/memory/index.ts',
        defaultValue: 'disabled / 探测后切换 online 或 degraded',
        desc: '当前向量图谱引擎探活健康度与 FTS5 降级指示',
      },
      {
        key: 'BacklinkIndex.schemaReady',
        type: 'boolean',
        source: 'src/plugins/knowledge/BacklinkIndex.ts',
        defaultValue: 'false -> 首次查询建表后为 true',
        desc: 'kb_links 独立边表索引是否已完成按需初始化与全量同步',
      },
    ],
  },

  'runtime-tools': {
    zoneId: 'runtime-tools',
    pluginKey: 'runtime-tools (workspaces / file-tools / exec / vision / media-gen)',
    roleSummary:
      '运行时受控工具执行插件：向智能体安全暴露多工作区沙箱文件读写与目录浏览（Workspaces/FileTools）、'
      + '受限命令执行与危险指令拦截（Exec）、本机视觉找色与模板匹配客户端（VisionClient）及媒体生成工具（MediaGen）。',
    entryFiles: [
      'src/plugins/runtime-tools/index.ts',
      'src/plugins/runtime-tools/Workspaces.ts',
      'src/plugins/runtime-tools/FileTools.ts',
      'src/plugins/runtime-tools/Exec.ts',
      'src/plugins/runtime-tools/VisionClient.ts',
      'src/plugins/runtime-tools/MediaGen.ts',
    ],
    functions: [
      {
        name: 'VisionSidecarClient.findColor / findTemplate',
        filePath: 'src/plugins/runtime-tools/VisionClient.ts',
        signature: '(input: VisionFindColorInput | VisionFindTemplateInput) => Promise<VisionResult>',
        purpose: '经严格回环白名单直连本机视觉侧车服务执行屏幕找色、比例统计与模板匹配',
        linkedNodeId: 'msg-vision-sidecar',
      },
      {
        name: 'validateVisionBaseUrl / resolveVisionBaseUrl',
        filePath: 'src/plugins/runtime-tools/VisionClient.ts',
        signature: '(rawUrl / input) => string',
        purpose: '封禁非本机外网地址与管理保留端口，防止视觉工具被诱导触发 SSRF',
        linkedNodeId: 'msg-vision-sidecar',
      },
      {
        name: 'FileToolsService.readFile / writeFile / listDir / searchFiles',
        filePath: 'src/plugins/runtime-tools/FileTools.ts',
        signature: '(input) => Promise<string>',
        purpose: '工作区沙箱内受控文件读取、安全搜索与需审批保护的写入操作',
      },
      {
        name: 'ExecService.runCommand',
        filePath: 'src/plugins/runtime-tools/Exec.ts',
        signature: '(input: RunCommandInput) => Promise<ExecCommandResult>',
        purpose: '在绑定工作区内安全派生子进程执行命令并带超时强杀与输出截断',
      },
      {
        name: 'WorkspacesService.registerManagedWorkspace / getWorkspaceTree',
        filePath: 'src/plugins/runtime-tools/Workspaces.ts',
        signature: '(input) => WorkspaceInfo | WorkspaceTreeResult',
        purpose: '动态注册、浏览与授权多工作区目录结构，支持按用户权限白名单过滤',
      },
      {
        name: 'MediaGenService.generateImage / generateSpeech',
        filePath: 'src/plugins/runtime-tools/MediaGen.ts',
        signature: '(input) => Promise<MediaGenResult>',
        purpose: '调用配额受控的图像生成与语音合成接口并脱敏错误信息',
      },
    ],
    tables: [
      {
        name: 'config.yaml (workspaces)',
        kind: 'config',
        location: '<dataDir>/config.yaml -> workspaces{}',
        purpose: '授权工作区名称与物理目录根路径映射边界',
        columns: [
          { name: 'name', type: 'string', desc: '工作区别名（如 default / docs）' },
          { name: 'rootPath', type: 'string', desc: 'Canonical 归一化后的允许根目录' },
        ],
      },
      {
        name: 'visionFramesCache',
        kind: 'memory',
        location: '本机 Vision Sidecar HTTP 服务内存',
        purpose: '注册复用的屏幕帧 frameId 与多模板特征缓存（离线优雅降级）',
        columns: [
          { name: 'frameId', type: 'string', desc: '单次或复用截屏帧标识符' },
          { name: 'roi', type: '{ x, y, width, height }', desc: '限定识别区域以加速匹配' },
        ],
      },
    ],
    types: [
      {
        name: 'VisionSidecarClient',
        kind: 'class',
        filePath: 'src/plugins/runtime-tools/VisionClient.ts',
        keyFields: ['getHealth', 'registerFrame', 'findColor', 'findMultiColor', 'colorRatio', 'findTemplate'],
        purpose: '带回环守卫、超时熔断与离线优雅降级的本机视觉侧车客户端',
      },
      {
        name: 'VisionFindTemplateInput / Result',
        kind: 'interface',
        filePath: 'src/plugins/runtime-tools/VisionClient.ts',
        keyFields: ['frameId | path | data', 'template', 'threshold', 'matches[]', 'available'],
        purpose: '模板图像匹配工具入参及命中矩形框返回结构',
      },
      {
        name: 'WorkspaceInfo',
        kind: 'interface',
        filePath: 'src/plugins/runtime-tools/Workspaces.ts',
        keyFields: ['name', 'root', 'writable'],
        purpose: '授权工作区物理路径与读写权限描述符',
      },
      {
        name: 'ExecCommandResult',
        kind: 'interface',
        filePath: 'src/plugins/runtime-tools/Exec.ts',
        keyFields: ['exitCode', 'stdout', 'stderr', 'timedOut', 'durationMs'],
        purpose: '受控命令行执行输出与耗时统计结果',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'WorkspacesService.workspacesMap',
        type: 'Map<string, WorkspaceInfo>',
        source: 'src/plugins/runtime-tools/Workspaces.ts',
        defaultValue: '包含 default 默认工作区',
        desc: '当前所有受信任授权工作区的名称到物理根路径索引',
      },
      {
        key: 'VisionSidecarService.baseUrl',
        type: 'string',
        source: 'src/plugins/runtime-tools/index.ts',
        defaultValue: '127.0.0.1 回环端口（离线时返回 degraded）',
        desc: '视觉侧车活跃探测端点地址',
      },
    ],
  },

  'trace-web': {
    zoneId: 'trace-web',
    pluginKey: 'trace + web-api',
    roleSummary:
      '可观测性追踪、架构快照回放与网页接口层插件：通过非阻塞事件旁听脱敏记录 trace_events 与 SHA-256'
      + ' context_blobs，自动持久化 4 链路实时运行回放快照，提供断线游标续传 SSE 实时推流、'
      + 'onSend 自动 Gzip 压缩、Obsidian 会话脱敏导出及桌面弹窗通知总线。',
    entryFiles: [
      'src/plugins/trace/index.ts',
      'src/plugins/trace/Schema.ts',
      'src/plugins/trace/ArchSnapshot.ts',
      'src/plugins/web-api/index.ts',
      'src/plugins/web-api/Compression.ts',
      'src/plugins/web-api/SessionExport.ts',
      'src/plugins/web-api/Notify.ts',
    ],
    functions: [
      {
        name: 'TraceService.recordEvent / querySessionTrace / getSnapshotBlob',
        filePath: 'src/plugins/trace/index.ts',
        signature: '(input) => Promise<TraceEventItem | TraceBlobRecord>',
        purpose: '非阻塞旁听并脱敏写入全量执行轨迹事件与 SHA-256 内容寻址上下文快照',
        linkedNodeId: 'trace-event-step',
      },
      {
        name: 'ArchSnapshotCollector.buildSnapshotsPayload',
        filePath: 'src/plugins/trace/ArchSnapshot.ts',
        signature: '(input: BuildArchSnapshotsInput) => ArchSnapshotsPayload',
        purpose: '聚合 4 条核心因果链路历次启动、#debug 消息、巡检派单与 SSE 推流真实回放快照',
      },
      {
        name: 'redactArchValue / redactCliArgv',
        filePath: 'src/plugins/trace/ArchSnapshot.ts',
        signature: '<T>(value: T) => T',
        purpose: '对架构回放变量、CLI 启动参数与嵌套 JSON 执行递归全量脱敏防密钥外泄',
      },
      {
        name: 'WebApiService.formatSseFrame / parseSseAfterSeq',
        filePath: 'src/plugins/web-api/index.ts',
        signature: '(input) => string | number',
        purpose: '格式化标准 UTF-8 SSE 直播帧并解析 afterSeq/Last-Event-ID 实现无重复断线续传',
        linkedNodeId: 'trace-sse-bus',
      },
      {
        name: 'WebApiService.getSseRuntimeStats',
        filePath: 'src/plugins/web-api/index.ts',
        signature: '() => WebApiSseRuntimeStats',
        purpose: '统计实时活跃 SSE 订阅数、累计推流帧数与最近推送事件元信息供回放透视',
        linkedNodeId: 'trace-sse-bus',
      },
      {
        name: 'registerGzipCompressionHook / clientAcceptsGzip / isCompressibleContentType',
        filePath: 'src/plugins/web-api/Compression.ts',
        signature: '(input) => void | boolean',
        purpose: '按 RFC 9110 对 >=1024B 文本/JSON 自动透明 Gzip 压缩，严格放行 text/event-stream',
        linkedNodeId: 'boot-http-gzip',
      },
      {
        name: 'formatSessionAsMarkdown / formatSessionAsJson / assertSessionExportAllowed',
        filePath: 'src/plugins/web-api/SessionExport.ts',
        signature: '(input) => string | Record<string, unknown> | void',
        purpose: '权限隔离校验后将完整对话脱敏渲染为带防注入 Frontmatter 的 Obsidian Markdown 或 JSON',
        linkedNodeId: 'trace-session-export',
      },
      {
        name: 'sendDesktopNotification',
        filePath: 'src/plugins/web-api/Notify.ts',
        signature: '(input: DesktopNotifyInput) => Promise<DesktopNotifyResult>',
        purpose: '通过受控端口桥接桌面端外框弹出原生人工拍板/审批提醒通知',
      },
    ],
    tables: [
      {
        name: 'trace_events',
        kind: 'sqlite',
        location: 'SQLite: trace_events',
        purpose: '全局严格单调递增序号的执行轨迹表（支撑断点续传与工作台时间线Diff）',
        columns: [
          { name: 'seq', type: 'INTEGER PRIMARY KEY', desc: '全局单调递增事件序号' },
          { name: 'session_id / event_name / kind', type: 'TEXT', desc: '归属会话、事件名与分类标识' },
          { name: 'source', type: 'TEXT NOT NULL', desc: '触发模块或源码位置' },
          { name: 'facts_json / changed_keys_json', type: 'TEXT NOT NULL', desc: '脱敏变量值与相对上步变更键数组' },
          { name: 'blob_hash', type: 'TEXT | NULL', desc: '关联 context_blobs 的 SHA-256 哈希' },
        ],
      },
      {
        name: 'context_blobs',
        kind: 'sqlite',
        location: 'SQLite: context_blobs',
        purpose: '按内容 SHA-256 去重的全量脱敏提示词与请求快照归档表',
        columns: [
          { name: 'hash', type: 'TEXT PRIMARY KEY', desc: '快照正文 SHA-256 哈希' },
          { name: 'content', type: 'TEXT NOT NULL', desc: '脱敏后完整快照正文' },
          { name: 'byte_len', type: 'INTEGER NOT NULL', desc: '正文 UTF-8 字节大小' },
        ],
      },
      {
        name: 'arch_boot_history.json & arch_patrol_history.json',
        kind: 'file',
        location: '<dataDir>/data/arch_*_history.json',
        purpose: '跨重启持久化历次启动与定时巡检架构回放快照文件（写入/读取双重脱敏）',
        columns: [
          { name: 'snapshots[]', type: 'ArchSnapshotRecord[]', desc: '含 hitNodeIds / hitEdgeIds / nodeValues 映射' },
        ],
      },
    ],
    types: [
      {
        name: 'TraceEventItem',
        kind: 'interface',
        filePath: 'src/plugins/trace/index.ts',
        keyFields: ['seq', 'sessionId', 'eventName', 'kind', 'source', 'facts', 'changedKeys', 'blobHash'],
        purpose: '后端查询与 SSE 实时推流统一使用的轨迹事件结构',
      },
      {
        name: 'ArchSnapshotsPayload',
        kind: 'interface',
        filePath: 'src/plugins/trace/ArchSnapshot.ts',
        keyFields: ['ok', 'boots[]', 'messages[]', 'patrols[]', 'streams[]'],
        purpose: 'GET /api/arch/snapshots（仅管理员）返回的 4 链路回放全集',
      },
      {
        name: 'ArchNodeLiveValue',
        kind: 'interface',
        filePath: 'src/plugins/trace/ArchSnapshot.ts',
        keyFields: ['hit', 'hitCount', 'durationMs', 'status', 'fields', 'raw'],
        purpose: '单个架构画布节点关联的实时运行脱敏变量键值表',
      },
      {
        name: 'FormatSessionMarkdownInput',
        kind: 'interface',
        filePath: 'src/plugins/web-api/SessionExport.ts',
        keyFields: ['session', 'messages', 'exportedAt'],
        purpose: 'Obsidian Markdown 会话导出渲染输入契约',
      },
    ],
    runtimeStateKeys: [
      {
        key: 'TraceService.recordMode',
        type: "'on_demand' | 'all'",
        source: 'src/plugins/trace/index.ts',
        defaultValue: "'on_demand'（由 #debug 按轮按需开启）",
        desc: '控制是否仅在开启调试会话时全量落库轨迹与上下文快照',
      },
      {
        key: 'WebApiService.sseStats',
        type: 'WebApiSseRuntimeStats',
        source: 'src/plugins/web-api/index.ts',
        defaultValue: 'activeSubscribers: 0, totalFramesSent: 0',
        desc: '全局实时 SSE 订阅者数量、累计帧计数与最近广播轨迹',
      },
    ],
  },
};

/** 区域蓝图快速检索入参（避免未验证字段报错）。 */
export function getZoneBlueprint(zoneId: BlueprintZoneId): PluginZoneBlueprint {
  return ARCH_ZONE_BLUEPRINTS[zoneId];
}

/**
 * 获取需求分类对应的中文展示标签与颜色元信息（遵循 JM003 禁用 switch）。
 * @param kind 需求类别枚举。
 * @returns 展示元信息对象。
 */
export function getArchRequirementKindMeta(kind: ArchRequirementKind): ArchRequirementKindMeta {
  return ARCH_REQUIREMENT_KIND_META[kind];
}

/** 解析当前可用存储对象（浏览器 localStorage 或调用方注入桩）。 */
function resolveRequirementStorage(
  customStorage?: ArchRequirementStorageLike,
): ArchRequirementStorageLike | undefined {
  if (customStorage !== undefined) return customStorage;
  if (typeof window === 'undefined') return undefined;

  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/** 校验单个反序列化需求备注记录结构合法性（防御脏数据）。 */
function parseValidRequirementNote(raw: unknown): ArchRequirementNote | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;

  const item = raw as Partial<ArchRequirementNote>;
  if (typeof item.id !== 'string' || item.id.trim().length === 0) return undefined;
  if (item.targetType !== 'zone' && item.targetType !== 'node') return undefined;
  if (typeof item.targetId !== 'string' || item.targetId.trim().length === 0) return undefined;

  if (typeof item.zoneId !== 'string' || !Object.hasOwn(ARCH_ZONE_BLUEPRINTS, item.zoneId)) {
    return undefined;
  }
  if (typeof item.content !== 'string' || item.content.trim().length === 0) return undefined;

  let resolvedKind: ArchRequirementKind = 'new_feature';
  if (
    item.kind === 'new_feature'
    || item.kind === 'ui_ux'
    || item.kind === 'bugfix'
    || item.kind === 'schema_field'
  ) {
    resolvedKind = item.kind;
  }
  let createdAt = Date.now();
  if (typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)) {
    createdAt = item.createdAt;
  }
  let updatedAt = createdAt;
  if (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)) {
    updatedAt = item.updatedAt;
  }

  return {
    id: item.id.trim(),
    targetType: item.targetType,
    targetId: item.targetId.trim(),
    zoneId: item.zoneId,
    kind: resolvedKind,
    content: item.content.trim(),
    done: item.done === true,
    createdAt,
    updatedAt,
  };
}

/**
 * 从 localStorage（或测试内存桩）读取全部已保存的插件与节点需求备注。
 * @param customStorage 可选自定义存储实现。
 * @returns 校验后的需求备注数组（按更新时间降序）。
 */
export function loadArchRequirements(
  customStorage?: ArchRequirementStorageLike,
): readonly ArchRequirementNote[] {
  const storage = resolveRequirementStorage(customStorage);
  if (storage === undefined) return [];

  try {
    const rawJson = storage.getItem(ARCH_REQUIREMENTS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return [];

    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    const validNotes: ArchRequirementNote[] = [];
    for (const candidate of parsed) {
      const note = parseValidRequirementNote(candidate);
      if (note !== undefined) {
        validNotes.push(note);
      }
    }
    validNotes.sort((left, right) => right.updatedAt - left.updatedAt);
    return validNotes;
  } catch {
    return [];
  }
}

/** 持久化保存需求列表的单对象入参（#783 规范）。 */
export interface SaveArchRequirementsInput {
  readonly notes: readonly ArchRequirementNote[];      /** 待保存的完整需求列表 */
  readonly storage?: ArchRequirementStorageLike;       /** 可选自定义存储对象 */
}

/**
 * 将架构画布需求备忘录列表写入 localStorage。
 * @param input 单对象入参。
 */
export function saveArchRequirements(input: SaveArchRequirementsInput): void {
  const storage = resolveRequirementStorage(input.storage);
  if (storage === undefined) return;

  try {
    storage.setItem(ARCH_REQUIREMENTS_STORAGE_KEY, JSON.stringify(input.notes));
  } catch {
    return;
  }
}

/** 新增一条需求备注的单对象入参。 */
export interface AddArchRequirementInput {
  readonly notes: readonly ArchRequirementNote[];    /** 当前需求列表 */
  readonly targetType: 'zone' | 'node';              /** 挂靠目标类型 */
  readonly targetId: string;                         /** 分区 ID 或节点 ID */
  readonly zoneId: BlueprintZoneId;                  /** 所属插件分区 ID */
  readonly kind: ArchRequirementKind;                /** 需求标签类型 */
  readonly content: string;                          /** 需求具体描述 */
  readonly nowMs?: number;                           /** 可选测试注入时间戳 */
}

/**
 * 纯函数向需求列表新增一条持久化备忘录。
 * @param input 单对象入参。
 * @returns 更新后的只读需求数组。
 */
export function addArchRequirementNote(input: AddArchRequirementInput): readonly ArchRequirementNote[] {
  const cleanContent = input.content.trim();
  if (cleanContent.length === 0) return input.notes;

  const ts = input.nowMs ?? Date.now();
  const randSuffix = Math.random().toString(36).slice(2, 7);
  const newNote: ArchRequirementNote = {
    id: `req_${String(ts)}_${randSuffix}`,
    targetType: input.targetType,
    targetId: input.targetId,
    zoneId: input.zoneId,
    kind: input.kind,
    content: cleanContent,
    done: false,
    createdAt: ts,
    updatedAt: ts,
  };
  return [newNote, ...input.notes];
}

/** 编辑已有需求备注内容的单对象入参。 */
export interface UpdateArchRequirementInput {
  readonly notes: readonly ArchRequirementNote[];    /** 当前需求列表 */
  readonly id: string;                               /** 待修改记录 ID */
  readonly content: string;                          /** 新描述正文 */
  readonly kind: ArchRequirementKind;                /** 新需求类型 */
  readonly nowMs?: number;                           /** 可选测试时间戳 */
}

/**
 * 纯函数修改指定 ID 需求备注的正文与标签类型。
 * @param input 单对象入参。
 * @returns 更新后的需求列表。
 */
export function updateArchRequirementNote(input: UpdateArchRequirementInput): readonly ArchRequirementNote[] {
  const cleanContent = input.content.trim();
  if (cleanContent.length === 0) return input.notes;

  const ts = input.nowMs ?? Date.now();
  return input.notes.map((item) => {
    if (item.id !== input.id) return item;

    return {
      ...item,
      content: cleanContent,
      kind: input.kind,
      updatedAt: ts,
    };
  });
}

/** 切换需求完成状态单对象入参。 */
export interface ToggleArchRequirementDoneInput {
  readonly notes: readonly ArchRequirementNote[];    /** 当前需求列表 */
  readonly id: string;                               /** 目标需求 ID */
  readonly nowMs?: number;                           /** 可选时间戳 */
}

/**
 * 纯函数切换指定需求条目的完成状态（done / pending）。
 * @param input 单对象入参。
 * @returns 更新后的需求列表。
 */
export function toggleArchRequirementDone(input: ToggleArchRequirementDoneInput): readonly ArchRequirementNote[] {
  const ts = input.nowMs ?? Date.now();
  return input.notes.map((item) => {
    if (item.id !== input.id) return item;

    return {
      ...item,
      done: !item.done,
      updatedAt: ts,
    };
  });
}

/** 删除需求条目单对象入参。 */
export interface DeleteArchRequirementInput {
  readonly notes: readonly ArchRequirementNote[];    /** 当前需求列表 */
  readonly id: string;                               /** 目标删除 ID */
}

/**
 * 纯函数从列表移除指定 ID 需求条目。
 * @param input 单对象入参。
 * @returns 删除后的需求数组。
 */
export function deleteArchRequirementNote(input: DeleteArchRequirementInput): readonly ArchRequirementNote[] {
  return input.notes.filter((item) => item.id !== input.id);
}

/** 按目标筛选需求单对象入参。 */
export interface FilterArchRequirementsInput {
  readonly notes: readonly ArchRequirementNote[];    /** 全部需求数组 */
  readonly targetType: 'zone' | 'node';              /** 筛选视角类型 */
  readonly targetId: string;                         /** 选中目标 ID */
  readonly includeZoneChildren?: boolean;            /** 插件视角下是否合并展示旗下节点的需求 */
}

/**
 * 按当前检查的插件分区或单个节点过滤相关需求备注。
 * @param input 单对象入参。
 * @returns 匹配的需求条目集合。
 */
export function getArchRequirementsByTarget(input: FilterArchRequirementsInput): readonly ArchRequirementNote[] {
  if (input.targetType === 'zone' && input.includeZoneChildren !== false) {
    return input.notes.filter((item) => item.zoneId === input.targetId);
  }
  return input.notes.filter((item) => item.targetType === input.targetType && item.targetId === input.targetId);
}

/**
 * 按插件分区汇总尚未完成的待办需求数量（用于画布分区标题徽标展示）。
 * @param notes 全部需求数组。
 * @returns 分区 ID 到未完成条数的映射。
 */
export function getPendingRequirementCountByZone(
  notes: readonly ArchRequirementNote[],
): ReadonlyMap<BlueprintZoneId, number> {
  const counts = new Map<BlueprintZoneId, number>();
  for (const note of notes) {
    if (note.done) {
      continue;
    }
    counts.set(note.zoneId, (counts.get(note.zoneId) ?? 0) + 1);
  }
  return counts;
}

/** 编译精准改造指令的单对象入参。 */
export interface CompileArchPromptInput {
  readonly targetType: 'zone' | 'node';                        /** 指令目标范围（插件或节点） */
  readonly zoneId: BlueprintZoneId;                            /** 所属插件分区 ID */
  readonly zoneTitle: string;                                  /** 分区中文主标 */
  readonly zoneDirPath: string;                                /** 分区目录路径 */
  readonly nodeSummary?: {
    readonly id: string;                                       /** 节点 ID */
    readonly title: string;                                    /** 节点中文标题 */
    readonly filePath: string;                                 /** 节点源码相对路径 */
    readonly symbolName: string;                               /** 节点核心函数或类型名 */
    readonly fieldNames: readonly string[];                    /** 核心属性/字段清单 */
  };
  readonly notes: readonly ArchRequirementNote[];              /** 待执行的改造需求列表 */
  readonly draftText?: string;                                 /** 当前输入框尚未保存的草稿 */
  readonly draftKind?: ArchRequirementKind;                    /** 当前输入草稿选择的需求类型 */
}

/** 编译输出的精准指令结构与一键派发任务摘要。 */
export interface CompiledArchPrompt {
  readonly taskTitle: string;      /** 适合一键创建任务的简洁标题 */
  readonly promptText: string;     /** 含精确文件路径、函数、数据表与需求明细的完整指令 */
}

/**
 * 根据插件或节点的真实代码蓝图与 Boss 需求备忘录，生成可直接粘贴给 AI 编程助手或派发任务的精准改造指令。
 * @param input 单对象入参。
 * @returns 标题与完整结构化指令文本。
 */
export function compileArchRequirementPrompt(input: CompileArchPromptInput): CompiledArchPrompt {
  const blueprint = ARCH_ZONE_BLUEPRINTS[input.zoneId];
  const pendingNotes = input.notes.filter((item) => !item.done);
  let allDisplayNotes = input.notes;
  if (pendingNotes.length > 0) {
    allDisplayNotes = pendingNotes;
  }
  const cleanDraft = (input.draftText ?? '').trim();

  const lines: string[] = [];
  let taskTitle = `[架构改造] ${input.zoneTitle}`;
  if (input.targetType === 'node' && input.nodeSummary !== undefined) {
    taskTitle = `[架构改造] ${input.zoneTitle} · ${input.nodeSummary.title}`;
    lines.push(`# 改造目标：${input.zoneTitle} -> ${input.nodeSummary.title}`);
    lines.push(`- 节点 ID：\`${input.nodeSummary.id}\``);
    lines.push(`- 目标源码文件：\`${input.nodeSummary.filePath}\``);
    lines.push(`- 关键符号/接口：\`${input.nodeSummary.symbolName}\``);
    if (input.nodeSummary.fieldNames.length > 0) {
      lines.push(`- 涉及字段/方法：${input.nodeSummary.fieldNames.map((f) => `\`${f}\``).join('、')}`);
    }
  }
  if (input.targetType === 'zone' || input.nodeSummary === undefined) {
    lines.push(`# 改造目标：${input.zoneTitle}（${input.zoneDirPath}）`);
  }

  lines.push('');
  lines.push('## 插件真实代码上下文（架构画布自动装配）');
  lines.push(`- 目录与模块范围：\`${input.zoneDirPath}\`（${blueprint.entryFiles.join('、')}）`);
  if (blueprint.tables.length > 0) {
    lines.push(
      `- 相关数据表与存储：${blueprint.tables.map((t) => `\`${t.name}\` (${t.location})`).join('、')}`,
    );
  }
  if (blueprint.functions.length > 0) {
    const topFns = blueprint.functions.slice(0, 8).map((fn) => `\`${fn.name}\``);
    lines.push(`- 核心函数/方法：${topFns.join('、')}`);
  }
  if (blueprint.types.length > 0) {
    const topTypes = blueprint.types.slice(0, 8).map((tp) => `\`${tp.name}\``);
    lines.push(`- 核心 TS 类型：${topTypes.join('、')}`);
  }

  lines.push('');
  lines.push('## 明确改造需求清单');
  let itemIndex = 1;
  if (cleanDraft.length > 0) {
    const draftMeta = getArchRequirementKindMeta(input.draftKind ?? 'new_feature');
    lines.push(`${String(itemIndex)}. [${draftMeta.label}] ${cleanDraft}`);
    itemIndex += 1;
  }
  for (const note of allDisplayNotes) {
    const kindMeta = getArchRequirementKindMeta(note.kind);
    let doneTag = '';
    if (note.done) {
      doneTag = '（已完成归档）';
    }
    lines.push(`${String(itemIndex)}. [${kindMeta.label}]${doneTag} ${note.content}`);
    itemIndex += 1;
  }
  if (itemIndex === 1) {
    lines.push('1. （尚未填写具体需求文案，请补充目标交互、字段或修复说明后执行）');
  }

  lines.push('');
  lines.push('## 工程约束');
  lines.push('- 严守仓库 JM001~JM012 规则与单对象参数契约，零 any、禁 switch、改完运行校验并补全测试。');

  return {
    taskTitle,
    promptText: lines.join('\n'),
  };
}

/** 因果边路径与防重叠标签几何结果。 */
export interface CausalEdgeGeometry {
  readonly path: string;      /** SVG 路径字符串 */
  readonly labelX: number;    /** 标签中心点 X */
  readonly labelY: number;    /** 标签中心点 Y */
}

/**
 * 清理相邻重复点与共线中间点，确保正交折线圆角计算稳健。
 * @param points 原始折线顶点列。
 * @returns 去重简化后的折线顶点。
 */
function simplifyOrthogonalPoints(
  points: readonly { readonly x: number; readonly y: number }[],
): { readonly x: number; readonly y: number }[] {
  const deduped: { readonly x: number; readonly y: number }[] = [];
  for (const pt of points) {
    const prev = deduped[deduped.length - 1];
    if (prev !== undefined && Math.abs(prev.x - pt.x) < 0.5 && Math.abs(prev.y - pt.y) < 0.5) {
      continue;
    }
    deduped.push(pt);
  }
  return deduped;
}

/**
 * 将正交折线顶点序列转换为带平滑二次贝塞尔圆角的 SVG 路径，避免连线穿透卡片。
 * @param rawPoints 折线顶点坐标列表（至少 2 点）。
 * @param cornerRadius 圆角半径像素（默认 14）。
 * @returns 标准 SVG d 路径字符串。
 */
export function buildRoundedOrthogonalPath(
  rawPoints: readonly { readonly x: number; readonly y: number }[],
  cornerRadius = 14,
): string {
  const pts = simplifyOrthogonalPoints(rawPoints);
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${String(pts[0]!.x)} ${String(pts[0]!.y)}`;

  if (pts.length === 2) {
    return `M ${String(pts[0]!.x)} ${String(pts[0]!.y)} L ${String(pts[1]!.x)} ${String(pts[1]!.y)}`;
  }

  const cmds: string[] = [`M ${String(pts[0]!.x)} ${String(pts[0]!.y)}`];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1]!;

    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const len1 = Math.hypot(dx1, dy1);
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len2 = Math.hypot(dx2, dy2);

    if (len1 < 1 || len2 < 1) {
      cmds.push(`L ${String(curr.x)} ${String(curr.y)}`);
      continue;
    }
    const r = Math.min(cornerRadius, len1 * 0.45, len2 * 0.45);
    const ux1 = dx1 / len1;
    const uy1 = dy1 / len1;
    const ux2 = dx2 / len2;
    const uy2 = dy2 / len2;

    const enterX = curr.x - ux1 * r;
    const enterY = curr.y - uy1 * r;
    const exitX = curr.x + ux2 * r;
    const exitY = curr.y + uy2 * r;
    cmds.push(`L ${String(enterX)} ${String(enterY)}`);
    cmds.push(`Q ${String(curr.x)} ${String(curr.y)} ${String(exitX)} ${String(exitY)}`);
  }

  const lastPt = pts[pts.length - 1]!;
  cmds.push(`L ${String(lastPt.x)} ${String(lastPt.y)}`);
  return cmds.join(' ');
}

/** 构造用于一键派发到统一任务清单的 POST ./api/tasks 载荷（安全只读组装）。 */
export function buildRequirementDispatchTaskInput(input: {
  readonly compiled: CompiledArchPrompt;
  readonly targetType: 'zone' | 'node';
  readonly targetId: string;
  readonly zoneId: BlueprintZoneId;
  readonly zoneTitle: string;
}): types.CreateTaskInput {
  return {
    title: input.compiled.taskTitle,
    description: input.compiled.promptText,
    status: 'todo',
    priority: 1,
    executor: 'bot',
    patrol: 'none',
    workspace: 'default',
    tags: ['架构画布', input.zoneId, input.zoneTitle],
    meta: {
      source: 'causal_arch_inspector',
      targetType: input.targetType,
      targetId: input.targetId,
      zoneId: input.zoneId,
    },
  };
}
