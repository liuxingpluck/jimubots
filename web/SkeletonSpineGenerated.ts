/**
 * 自动生成的 JimuBots 核心骨架竖图静态快照（由 scripts/Gen_Skeleton_Spine.ts 扫描源码生成，请勿手工修改）。
 * 包含 4 个核心骨架文件的实时函数行号区间、9 个核心事件发射行号及 src/plugins 真实订阅清单。
 */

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

/** 函数卡片内的分步说明条目。 */
export interface SkeletonFunctionStep {
  readonly label: string;
  readonly lineRange: string;
  readonly detail: string;
}

/** 函数卡片内联标注的发射事件条目。 */
export interface SkeletonEmittedEventRef {
  readonly eventName: SkeletonEventName;
  readonly dispatchKind: SkeletonEventDispatchKind;
  readonly line: number;
}

/** 单个函数或入口区块的实时扫描条目。 */
export interface SkeletonFunctionSnapshot {
  readonly id: string;
  readonly fileId: SkeletonFileId;
  readonly className?: string;
  readonly signature: string;
  readonly displayName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly summary: string;
  readonly isEntryStart?: boolean;
  readonly steps?: readonly SkeletonFunctionStep[];
  readonly emittedEvents: readonly SkeletonEmittedEventRef[];
}

/** 单个核心骨架文件的实时扫描条目。 */
export interface SkeletonFileSnapshot {
  readonly id: SkeletonFileId;
  readonly relPath: string;
  readonly title: string;
  readonly subtitle: string;
  readonly serviceBadge: string;
  readonly totalLines: number;
  readonly pureCodeLines: number;
  readonly functions: readonly SkeletonFunctionSnapshot[];
}

/** 单个插件文件的真实事件监听记录。 */
export interface SkeletonPluginListenerSnapshot {
  readonly pluginName: string;
  readonly pluginTier: SkeletonPluginTier;
  readonly fileRelPath: string;
  readonly fileShortName: string;
  readonly eventName: SkeletonEventName;
  readonly line: number;
  readonly prepend: boolean;
  readonly roleSummary: string;
}

/** 经 Cordis internal/dispatch 旁路监听全部事件的观测器记录。 */
export interface SkeletonDispatchObserverSnapshot {
  readonly pluginName: string;
  readonly fileRelPath: string;
  readonly fileShortName: string;
  readonly line: number;
  readonly roleSummary: string;
}

/** 单个核心事件的完整发射与订阅快照。 */
export interface SkeletonEventSnapshot {
  readonly name: SkeletonEventName;
  readonly section: 'lifecycle' | 'session';
  readonly dispatchKind: SkeletonEventDispatchKind;
  readonly gateLabel: string;
  readonly emitterFileId: SkeletonFileId;
  readonly emitterFunctionId: string;
  readonly emitterFileRelPath: string;
  readonly emitLine: number;
  readonly summary: string;
  readonly listeners: readonly SkeletonPluginListenerSnapshot[];
  readonly dispatchObservers: readonly SkeletonDispatchObserverSnapshot[];
}

/** 全量核心骨架竖图静态快照数据结构。 */
export interface SkeletonSpineSnapshotData {
  readonly schemaVersion: number;
  readonly totalPureCodeLines: number;
  readonly totalRawLines: number;
  readonly files: readonly SkeletonFileSnapshot[];
  readonly events: readonly SkeletonEventSnapshot[];
}

/** 由 scripts/Gen_Skeleton_Spine.ts 自动同步生成的最新骨架竖图快照。 */
export const SKELETON_SPINE_SNAPSHOT: SkeletonSpineSnapshotData = {
  "schemaVersion": 1,
  "totalPureCodeLines": 480,
  "totalRawLines": 766,
  "files": [
    {
      "id": "main",
      "relPath": "src/Main.ts",
      "title": "src/Main.ts",
      "subtitle": "主装配入口与 CLI 生命周期中轴",
      "serviceBadge": "入口中轴 · 装配总控",
      "totalLines": 169,
      "pureCodeLines": 127,
      "functions": [
        {
          "id": "main:createApp",
          "fileId": "main",
          "signature": "export async function createApp(appOptions)",
          "displayName": "createApp",
          "startLine": 42,
          "endLine": 108,
          "summary": "按固定顺序挂载 3 大骨架服务、拓扑挂载全部插件、按需启动 HTTP 并广播 ready。",
          "emittedEvents": [
            {
              "eventName": "http/register",
              "dispatchKind": "serial",
              "line": 86
            },
            {
              "eventName": "ready",
              "dispatchKind": "emit",
              "line": 97
            }
          ],
          "steps": [
            {
              "label": "Step 1 · 挂载 3 大核心服务",
              "lineRange": "L49-54",
              "detail": "按固定顺序挂载 Resources → Tools → Sessions，奠定配置、工具与会话底座。"
            },
            {
              "label": "Step 2 · 拓扑挂载内置插件",
              "lineRange": "L60-78",
              "detail": "经 plugins/Index.ts 按 inject/optionalInject 拓扑排序挂载配置插件并登记 pluginStatus。"
            },
            {
              "label": "Step 3 · 启动 HTTP 并注册路由",
              "lineRange": "L83-88",
              "detail": "startHttp 为真时创建 JimuHttpServer，串行触发 http/register 挂载全部插件路由后 start()。"
            },
            {
              "label": "Step 4 · 广播 ready 开工信号",
              "lineRange": "L97",
              "detail": "向全部已挂载插件发射 ready(argv)，触发工具注册、外设长连接与定时任务启动。"
            }
          ]
        },
        {
          "id": "main:close",
          "fileId": "main",
          "signature": "async close(): Promise<void>",
          "displayName": "close",
          "startLine": 101,
          "endLine": 106,
          "summary": "JimuApp 优雅关停句柄：先关闭 Fastify HTTP 服务，再销毁 Cordis 容器释放插件资源。",
          "emittedEvents": []
        },
        {
          "id": "main:runMain",
          "fileId": "main",
          "signature": "export async function runMain(argv, runtimeOptions)",
          "displayName": "runMain",
          "startLine": 122,
          "endLine": 155,
          "summary": "解析 CLI 子命令（version / db-migrate / serve），校验参数后调用 createApp 启动并阻塞等待退出信号。",
          "emittedEvents": []
        },
        {
          "id": "main:isMainEntry",
          "fileId": "main",
          "signature": "if (isMainEntry) { runMain(process.argv.slice(2)) }",
          "displayName": "isMainEntry 入口判断",
          "startLine": 157,
          "endLine": 169,
          "summary": "直接运行进程时的第一行入口：检测 import.meta.main，将命令行参数交给 runMain 并兜底退出码。",
          "emittedEvents": [],
          "isEntryStart": true
        }
      ]
    },
    {
      "id": "resources",
      "relPath": "src/Resources.ts",
      "title": "src/Resources.ts",
      "subtitle": "配置解析校验、热重载与安全目录骨架",
      "serviceBadge": "Cordis Service: resources",
      "totalLines": 114,
      "pureCodeLines": 64,
      "functions": [
        {
          "id": "resources:constructor",
          "fileId": "resources",
          "signature": "constructor(ctx, resourcesOptions)",
          "displayName": "Resources.constructor",
          "startLine": 48,
          "endLine": 70,
          "summary": "解析数据根目录绝对路径，按「内联 YAML → 磁盘 config.yaml → 默认本机配置」优先级一次性校验加载。",
          "emittedEvents": [],
          "className": "Resources"
        },
        {
          "id": "resources:reloadConfig",
          "fileId": "resources",
          "signature": "reloadConfig(): JimuConfig",
          "displayName": "reloadConfig",
          "startLine": 76,
          "endLine": 84,
          "summary": "安全重读磁盘 config.yaml，校验结构与供应商密钥防劫持规则，合并后调用 applyConfig 生效。",
          "emittedEvents": [],
          "className": "Resources"
        },
        {
          "id": "resources:applyConfig",
          "fileId": "resources",
          "signature": "applyConfig(nextConfig): void",
          "displayName": "applyConfig",
          "startLine": 90,
          "endLine": 94,
          "summary": "先替换内存配置快照 this.config，再异步广播 config/reloaded 通知各插件热刷新。",
          "emittedEvents": [
            {
              "eventName": "config/reloaded",
              "dispatchKind": "emit",
              "line": 93
            }
          ],
          "className": "Resources"
        },
        {
          "id": "resources:getRuntimeDir",
          "fileId": "resources",
          "signature": "getRuntimeDir(subDir): string",
          "displayName": "getRuntimeDir",
          "startLine": 101,
          "endLine": 113,
          "summary": "拦截空串、盘符、绝对路径与 .. 目录穿越，按需创建并返回数据目录下的安全运行子目录。",
          "emittedEvents": [],
          "className": "Resources"
        }
      ]
    },
    {
      "id": "tools",
      "relPath": "src/Tools.ts",
      "title": "src/Tools.ts",
      "subtitle": "工具注册表、权限过滤与关口三执行器",
      "serviceBadge": "Cordis Service: tools",
      "totalLines": 147,
      "pureCodeLines": 90,
      "functions": [
        {
          "id": "tools:constructor",
          "fileId": "tools",
          "signature": "constructor(ctx)",
          "displayName": "Tools.constructor",
          "startLine": 59,
          "endLine": 61,
          "summary": "向 Cordis 容器注册 ctx.tools 服务并初始化工具定义登记表 toolSpecs。",
          "emittedEvents": [],
          "className": "Tools"
        },
        {
          "id": "tools:register",
          "fileId": "tools",
          "signature": "register(toolSpec): void",
          "displayName": "register",
          "startLine": 67,
          "endLine": 81,
          "summary": "登记工具并绑定插件 ctx.effect 生命周期，禁止同名静默覆盖，插件卸载时自动注销支持热插拔。",
          "emittedEvents": [],
          "className": "Tools"
        },
        {
          "id": "tools:listForKind",
          "fileId": "tools",
          "signature": "listForKind(sessionKind): ToolSummary[]",
          "displayName": "listForKind",
          "startLine": 88,
          "endLine": 103,
          "summary": "按会话类型（如 front / work）过滤可用工具清单，组装名称、说明与参数 Schema 透传给模型。",
          "emittedEvents": [],
          "className": "Tools"
        },
        {
          "id": "tools:execute",
          "fileId": "tools",
          "signature": "async execute(toolCall, session, abortSignal)",
          "displayName": "execute",
          "startLine": 112,
          "endLine": 146,
          "summary": "先经关口三 session/before-tool 串行审查（可 deny 拒执或 stop 喊停），再验权验参并安全执行工具。",
          "emittedEvents": [
            {
              "eventName": "session/before-tool",
              "dispatchKind": "serial",
              "line": 3
            }
          ],
          "className": "Tools"
        }
      ]
    },
    {
      "id": "sessions",
      "relPath": "src/Sessions.ts",
      "title": "src/Sessions.ts",
      "subtitle": "单场会话状态机、推理主循环与 LRU 会话池",
      "serviceBadge": "Cordis Service: sessions",
      "totalLines": 336,
      "pureCodeLines": 199,
      "functions": [
        {
          "id": "sessions:Session.constructor",
          "fileId": "sessions",
          "signature": "constructor(ctx, row)",
          "displayName": "Session.constructor",
          "startLine": 66,
          "endLine": 69,
          "summary": "构造单场会话实例，绑定 Cordis 上下文与初始/恢复的会话状态行 row。",
          "emittedEvents": [],
          "className": "Session"
        },
        {
          "id": "sessions:Session.send",
          "fileId": "sessions",
          "signature": "send(text): void",
          "displayName": "send",
          "startLine": 75,
          "endLine": 78,
          "summary": "追加一条用户输入消息到会话历史，内部调用 append 广播 session/new-message 通知。",
          "emittedEvents": [],
          "className": "Session"
        },
        {
          "id": "sessions:Session.stop",
          "fileId": "sessions",
          "signature": "stop(reason): void",
          "displayName": "stop",
          "startLine": 84,
          "endLine": 91,
          "summary": "立即中止进行中的模型或工具 AbortSignal，记录停止原因并切态为 stopped。",
          "emittedEvents": [],
          "className": "Session"
        },
        {
          "id": "sessions:Session.getMeta",
          "fileId": "sessions",
          "signature": "getMeta<T>(key): T | undefined",
          "displayName": "getMeta",
          "startLine": 98,
          "endLine": 103,
          "summary": "仅读取 session.row.meta 自身属性，避免原型链命中，供插件安全读取扩展字段。",
          "emittedEvents": [],
          "className": "Session"
        },
        {
          "id": "sessions:Session.setMeta",
          "fileId": "sessions",
          "signature": "setMeta(key, value): void",
          "displayName": "setMeta",
          "startLine": 110,
          "endLine": 116,
          "summary": "拦截 __proto__ / constructor / prototype 保留键防污染，写入随会话持久化的扩展元数据。",
          "emittedEvents": [],
          "className": "Session"
        },
        {
          "id": "sessions:Session.run",
          "fileId": "sessions",
          "signature": "async run(): Promise<SessionRow>",
          "displayName": "run",
          "startLine": 122,
          "endLine": 150,
          "summary": "幂等防重入，切态 running 后循环推进 runOneStep（安全上限 9999 步），任何异常必收敛为 failed。",
          "emittedEvents": [],
          "className": "Session"
        },
        {
          "id": "sessions:Session.runOneStep",
          "fileId": "sessions",
          "signature": "private async runOneStep(abortSignal)",
          "displayName": "runOneStep",
          "startLine": 157,
          "endLine": 204,
          "summary": "单步推理核心：拉取工具表 → 过关口一 before-model → 过关口二 after-model → 无工具则 done，否则调工具。",
          "emittedEvents": [
            {
              "eventName": "session/before-model",
              "dispatchKind": "serial",
              "line": 173
            },
            {
              "eventName": "session/after-model",
              "dispatchKind": "serial",
              "line": 187
            }
          ],
          "className": "Session"
        },
        {
          "id": "sessions:Session.executeToolCalls",
          "fileId": "sessions",
          "signature": "private async executeToolCalls(toolCalls, abortSignal)",
          "displayName": "executeToolCalls",
          "startLine": 212,
          "endLine": 234,
          "summary": "逐个调 ctx.tools.execute（含关口三）→ 过关口四 after-tool 审查结果 → 入历史；若 stop 则立即喊停。",
          "emittedEvents": [
            {
              "eventName": "session/after-tool",
              "dispatchKind": "serial",
              "line": 219
            }
          ],
          "className": "Session"
        },
        {
          "id": "sessions:Session.append",
          "fileId": "sessions",
          "signature": "private append(newMessage): void",
          "displayName": "append",
          "startLine": 240,
          "endLine": 243,
          "summary": "将消息推入内存历史 this.messages，并广播不可拦截的 session/new-message 通知事件。",
          "emittedEvents": [
            {
              "eventName": "session/new-message",
              "dispatchKind": "emit",
              "line": 242
            }
          ],
          "className": "Session"
        },
        {
          "id": "sessions:Session.transition",
          "fileId": "sessions",
          "signature": "private transition(nextState): void",
          "displayName": "transition",
          "startLine": 249,
          "endLine": 255,
          "summary": "状态实际变化时更新 row.state 并广播 session/change 通知（同状态幂等跳过）。",
          "emittedEvents": [
            {
              "eventName": "session/change",
              "dispatchKind": "emit",
              "line": 254
            }
          ],
          "className": "Session"
        },
        {
          "id": "sessions:Sessions.constructor",
          "fileId": "sessions",
          "signature": "constructor(ctx, sessionsOptions?)",
          "displayName": "Sessions.constructor",
          "startLine": 269,
          "endLine": 272,
          "summary": "声明前置强依赖 inject = [tools]，注册 ctx.sessions 服务并设定 LRU 内存会话缓存上限。",
          "emittedEvents": [],
          "className": "Sessions"
        },
        {
          "id": "sessions:Sessions.create",
          "fileId": "sessions",
          "signature": "create(createOptions?): Session",
          "displayName": "create",
          "startLine": 279,
          "endLine": 300,
          "summary": "创建或复用内存会话实例（支持数据库历史种子回填），刷新 LRU 顺序并淘汰最旧空闲会话。",
          "emittedEvents": [],
          "className": "Sessions"
        },
        {
          "id": "sessions:Sessions.get",
          "fileId": "sessions",
          "signature": "get(sessionId): Session | undefined",
          "displayName": "get",
          "startLine": 307,
          "endLine": 314,
          "summary": "按会话 ID 查询内存缓存中的会话实例，命中时将其移至 LRU 末尾刷新活跃度。",
          "emittedEvents": [],
          "className": "Sessions"
        },
        {
          "id": "sessions:Sessions.evict",
          "fileId": "sessions",
          "signature": "evict(sessionId): boolean",
          "displayName": "evict",
          "startLine": 321,
          "endLine": 327,
          "summary": "手动逐出指定空闲会话缓存；对 running 运行中会话严格保护，禁止强行淘汰。",
          "emittedEvents": [],
          "className": "Sessions"
        },
        {
          "id": "sessions:Sessions.list",
          "fileId": "sessions",
          "signature": "list(): SessionRow[]",
          "displayName": "list",
          "startLine": 333,
          "endLine": 335,
          "summary": "列出当前内存缓存中全部会话的状态行快照（按 LRU 活跃顺序排列）。",
          "emittedEvents": [],
          "className": "Sessions"
        }
      ]
    }
  ],
  "events": [
    {
      "name": "http/register",
      "section": "lifecycle",
      "dispatchKind": "serial",
      "gateLabel": "ctx.serial · 路由挂载",
      "emitterFileId": "main",
      "emitterFunctionId": "main:createApp",
      "emitterFileRelPath": "src/Main.ts",
      "emitLine": 86,
      "summary": "HTTP 服务启动前串行触发，各插件按顺序向 Fastify 实例注册业务 API 与静态页面路由。",
      "listeners": [
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/SubSessions.ts",
          "fileShortName": "SubSessions.ts",
          "eventName": "http/register",
          "line": 309,
          "prepend": false,
          "roleSummary": "挂载子会话派发、状态查询与取消路由"
        },
        {
          "pluginName": "auth",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/auth/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 950,
          "prepend": false,
          "roleSummary": "挂载账号登录、改密、登出与成员管理路由"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/FastDecision.ts",
          "fileShortName": "FastDecision.ts",
          "eventName": "http/register",
          "line": 1294,
          "prepend": false,
          "roleSummary": "挂载极速决策状态查询与协同控制路由"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Personas.ts",
          "fileShortName": "Personas.ts",
          "eventName": "http/register",
          "line": 857,
          "prepend": false,
          "roleSummary": "挂载角色模板读取与编辑 API 路由"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Relay.ts",
          "fileShortName": "Relay.ts",
          "eventName": "http/register",
          "line": 1774,
          "prepend": false,
          "roleSummary": "挂载外部 AI 协同中继轮询与回信接口"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Swarm.ts",
          "fileShortName": "Swarm.ts",
          "eventName": "http/register",
          "line": 704,
          "prepend": false,
          "roleSummary": "挂载蜂群协作任务与拓扑观测接口"
        },
        {
          "pluginName": "ctlist",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/ctlist/Checklist.ts",
          "fileShortName": "Checklist.ts",
          "eventName": "http/register",
          "line": 3986,
          "prepend": false,
          "roleSummary": "挂载工作清单静态页面与条目增删改查接口"
        },
        {
          "pluginName": "ctlist",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/ctlist/Tasks.ts",
          "fileShortName": "Tasks.ts",
          "eventName": "http/register",
          "line": 1612,
          "prepend": false,
          "roleSummary": "挂载任务池与待拍板决策中心路由"
        },
        {
          "pluginName": "feishu",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/feishu/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 1574,
          "prepend": false,
          "roleSummary": "挂载飞书事件回调、卡片交互与管理路由"
        },
        {
          "pluginName": "memory",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/memory/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 944,
          "prepend": false,
          "roleSummary": "挂载记忆检索、写入与状态诊断接口"
        },
        {
          "pluginName": "programs",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/programs/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 788,
          "prepend": false,
          "roleSummary": "挂载外部托管程序启停与日志查询路由"
        },
        {
          "pluginName": "runtime-tools",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/runtime-tools/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 515,
          "prepend": false,
          "roleSummary": "挂载视觉识图与运行时工具辅助路由"
        },
        {
          "pluginName": "runtime-tools",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/runtime-tools/Workspaces.ts",
          "fileShortName": "Workspaces.ts",
          "eventName": "http/register",
          "line": 423,
          "prepend": false,
          "roleSummary": "挂载授权工作区浏览、上传与管理路由"
        },
        {
          "pluginName": "security-gate",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/security-gate/Approval.ts",
          "fileShortName": "Approval.ts",
          "eventName": "http/register",
          "line": 387,
          "prepend": false,
          "roleSummary": "挂载人工审批待办列表、拍板与模式配置路由"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 1219,
          "prepend": false,
          "roleSummary": "挂载事件轨迹查询与架构运行快照接口"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "http/register",
          "line": 557,
          "prepend": true,
          "roleSummary": "向 Fastify HTTP 实例注册插件业务路由"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "http/register",
          "line": 565,
          "prepend": false,
          "roleSummary": "向 Fastify HTTP 实例注册插件业务路由"
        },
        {
          "pluginName": "web-api",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 1745,
          "prepend": false,
          "roleSummary": "挂载主控制台静态资源、对话、设置与 SSE 路由"
        },
        {
          "pluginName": "jev-decision",
          "pluginTier": "extension",
          "fileRelPath": "src/plugins/jev-decision/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 473,
          "prepend": false,
          "roleSummary": "挂载 JEV 决策观测与策略调节路由"
        },
        {
          "pluginName": "peer-node",
          "pluginTier": "extension",
          "fileRelPath": "src/plugins/peer-node/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 282,
          "prepend": false,
          "roleSummary": "挂载多机友机节点邀请、配对与互联 API"
        },
        {
          "pluginName": "playground",
          "pluginTier": "extension",
          "fileRelPath": "src/plugins/playground/index.ts",
          "fileShortName": "index.ts",
          "eventName": "http/register",
          "line": 131,
          "prepend": false,
          "roleSummary": "挂载插件诊断与载荷联调观测路由"
        }
      ],
      "dispatchObservers": []
    },
    {
      "name": "ready",
      "section": "lifecycle",
      "dispatchKind": "emit",
      "gateLabel": "ctx.emit · 开工通知",
      "emitterFileId": "main",
      "emitterFunctionId": "main:createApp",
      "emitterFileRelPath": "src/Main.ts",
      "emitLine": 97,
      "summary": "3 大核心骨架、全部插件与 HTTP 就绪后异步广播，触发工具注册、飞书连接、队列恢复与后台巡检。",
      "listeners": [
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/Genes.ts",
          "fileShortName": "Genes.ts",
          "eventName": "ready",
          "line": 435,
          "prepend": false,
          "roleSummary": "注册按需读取技能基因文档的 load_skill 工具"
        },
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/SessionQueue.ts",
          "fileShortName": "SessionQueue.ts",
          "eventName": "ready",
          "line": 656,
          "prepend": false,
          "roleSummary": "启动会话串行队列并恢复未完成排队任务"
        },
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/SubSessions.ts",
          "fileShortName": "SubSessions.ts",
          "eventName": "ready",
          "line": 305,
          "prepend": false,
          "roleSummary": "注册子会话派发工具并挂载已有 HTTP 实例"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Relay.ts",
          "fileShortName": "Relay.ts",
          "eventName": "ready",
          "line": 1779,
          "prepend": false,
          "roleSummary": "初始化外部协同中继轮询与接管状态机"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Swarm.ts",
          "fileShortName": "Swarm.ts",
          "eventName": "ready",
          "line": 707,
          "prepend": false,
          "roleSummary": "注册蜂群编排工具并恢复在途协作槽位"
        },
        {
          "pluginName": "ctlist",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/ctlist/ChecklistTools.ts",
          "fileShortName": "ChecklistTools.ts",
          "eventName": "ready",
          "line": 590,
          "prepend": false,
          "roleSummary": "向工具骨架注册工作清单读写与推进工具"
        },
        {
          "pluginName": "ctlist",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/ctlist/Tasks.ts",
          "fileShortName": "Tasks.ts",
          "eventName": "ready",
          "line": 1615,
          "prepend": false,
          "roleSummary": "注册任务管理工具并初始化任务调度状态"
        },
        {
          "pluginName": "feishu",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/feishu/index.ts",
          "fileShortName": "index.ts",
          "eventName": "ready",
          "line": 1579,
          "prepend": false,
          "roleSummary": "建立飞书长连接/事件接收通道并准备收发消息"
        },
        {
          "pluginName": "programs",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/programs/index.ts",
          "fileShortName": "index.ts",
          "eventName": "ready",
          "line": 792,
          "prepend": false,
          "roleSummary": "按配置拉起自启托管程序并开启健康探活"
        },
        {
          "pluginName": "runtime-tools",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/runtime-tools/Workspaces.ts",
          "fileShortName": "Workspaces.ts",
          "eventName": "ready",
          "line": 419,
          "prepend": false,
          "roleSummary": "注册授权工作区文件与目录读写工具"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "eventName": "ready",
          "line": 1223,
          "prepend": false,
          "roleSummary": "完成启动阶段轨迹建档并启动定时清理"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "ready",
          "line": 596,
          "prepend": false,
          "roleSummary": "响应系统就绪信号完成工具注册或后台启动"
        },
        {
          "pluginName": "web-api",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/web-api/Notify.ts",
          "fileShortName": "Notify.ts",
          "eventName": "ready",
          "line": 300,
          "prepend": false,
          "roleSummary": "按需注册桌面系统通知工具"
        },
        {
          "pluginName": "peer-node",
          "pluginTier": "extension",
          "fileRelPath": "src/plugins/peer-node/index.ts",
          "fileShortName": "index.ts",
          "eventName": "ready",
          "line": 285,
          "prepend": false,
          "roleSummary": "拉起远端友机节点心跳探测与连接维护"
        },
        {
          "pluginName": "mock-echo",
          "pluginTier": "test",
          "fileRelPath": "src/plugins/mock-echo/index.ts",
          "fileShortName": "index.ts",
          "eventName": "ready",
          "line": 124,
          "prepend": false,
          "roleSummary": "测试辅助：记录 ready 启动时序轨迹"
        }
      ],
      "dispatchObservers": []
    },
    {
      "name": "config/reloaded",
      "section": "lifecycle",
      "dispatchKind": "emit",
      "gateLabel": "ctx.emit · 热重载通知",
      "emitterFileId": "resources",
      "emitterFunctionId": "resources:applyConfig",
      "emitterFileRelPath": "src/Resources.ts",
      "emitLine": 93,
      "summary": "config.yaml 重读校验通过并替换内存快照后异步广播，通知插件无重启同步最新配置与令牌。",
      "listeners": [
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/Bots.ts",
          "fileShortName": "Bots.ts",
          "eventName": "config/reloaded",
          "line": 2005,
          "prepend": false,
          "roleSummary": "热同步机器人列表、默认模型与人设配置"
        },
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/ModelPi.ts",
          "fileShortName": "ModelPi.ts",
          "eventName": "config/reloaded",
          "line": 803,
          "prepend": false,
          "roleSummary": "热刷新模型供应商凭证与可用模型路由表"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Relay.ts",
          "fileShortName": "Relay.ts",
          "eventName": "config/reloaded",
          "line": 1784,
          "prepend": false,
          "roleSummary": "热同步外部协同节点白名单与中继参数"
        },
        {
          "pluginName": "feishu",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/feishu/index.ts",
          "fileShortName": "index.ts",
          "eventName": "config/reloaded",
          "line": 1587,
          "prepend": false,
          "roleSummary": "热重载飞书应用凭证、群策略与机器人绑定"
        },
        {
          "pluginName": "memory",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/memory/index.ts",
          "fileShortName": "index.ts",
          "eventName": "config/reloaded",
          "line": 941,
          "prepend": false,
          "roleSummary": "热刷新记忆检索引擎与外置记忆连接配置"
        },
        {
          "pluginName": "programs",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/programs/index.ts",
          "fileShortName": "index.ts",
          "eventName": "config/reloaded",
          "line": 798,
          "prepend": false,
          "roleSummary": "热同步托管程序清单并平滑收敛运行状态"
        },
        {
          "pluginName": "runtime-tools",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/runtime-tools/Workspaces.ts",
          "fileShortName": "Workspaces.ts",
          "eventName": "config/reloaded",
          "line": 415,
          "prepend": false,
          "roleSummary": "热刷新授权工作区目录白名单配置"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "eventName": "config/reloaded",
          "line": 1215,
          "prepend": false,
          "roleSummary": "热切换全链路事件记录模式与采样策略"
        },
        {
          "pluginName": "web-api",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "eventName": "config/reloaded",
          "line": 1749,
          "prepend": false,
          "roleSummary": "热更新 HTTP 鉴权令牌与远端访问策略"
        },
        {
          "pluginName": "peer-node",
          "pluginTier": "extension",
          "fileRelPath": "src/plugins/peer-node/index.ts",
          "fileShortName": "index.ts",
          "eventName": "config/reloaded",
          "line": 288,
          "prepend": false,
          "roleSummary": "热同步远端友机节点配置与令牌信息"
        }
      ],
      "dispatchObservers": []
    },
    {
      "name": "session/before-model",
      "section": "session",
      "dispatchKind": "serial",
      "gateLabel": "ctx.serial · 关口一",
      "emitterFileId": "sessions",
      "emitterFunctionId": "sessions:Session.runOneStep",
      "emitterFileRelPath": "src/Sessions.ts",
      "emitLine": 173,
      "summary": "调用模型前串行拦门：前置插件注入基因提示词与稳定前缀裁剪，模型插件填充 answer，任意插件可写 stop 喊停。",
      "listeners": [
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/Bots.ts",
          "fileShortName": "Bots.ts",
          "eventName": "session/before-model",
          "line": 2015,
          "prepend": true,
          "roleSummary": "前置注入基因提示词、活跃消息窗口与访客隔离护栏"
        },
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/ContextFit.ts",
          "fileShortName": "ContextFit.ts",
          "eventName": "session/before-model",
          "line": 1215,
          "prepend": true,
          "roleSummary": "前置排序工具清单并执行稳定前缀裁剪与去重"
        },
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/ModelPi.ts",
          "fileShortName": "ModelPi.ts",
          "eventName": "session/before-model",
          "line": 808,
          "prepend": false,
          "roleSummary": "调用底层大模型 API 生成回答并填入 req.answer"
        },
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Swarm.ts",
          "fileShortName": "Swarm.ts",
          "eventName": "session/before-model",
          "line": 712,
          "prepend": false,
          "roleSummary": "向蜂群成员会话注入协同任务与上下文提示"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/before-model",
          "line": 1204,
          "prepend": true,
          "roleSummary": "在模型调用前参与请求改写或推理响应"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/before-model",
          "line": 1232,
          "prepend": false,
          "roleSummary": "在模型调用前参与请求改写或推理响应"
        },
        {
          "pluginName": "mock-echo",
          "pluginTier": "test",
          "fileRelPath": "src/plugins/mock-echo/index.ts",
          "fileShortName": "index.ts",
          "eventName": "session/before-model",
          "line": 129,
          "prepend": false,
          "roleSummary": "测试辅助：模拟模型返回固定文本或工具调用"
        }
      ],
      "dispatchObservers": [
        {
          "pluginName": "trace",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "line": 2222,
          "roleSummary": "经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照"
        },
        {
          "pluginName": "web-api",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "line": 1756,
          "roleSummary": "经 internal/dispatch 旁路向在线会话 SSE 流实时推送过程步骤"
        }
      ]
    },
    {
      "name": "session/after-model",
      "section": "session",
      "dispatchKind": "serial",
      "gateLabel": "ctx.serial · 关口二",
      "emitterFileId": "sessions",
      "emitterFunctionId": "sessions:Session.runOneStep",
      "emitterFileRelPath": "src/Sessions.ts",
      "emitLine": 187,
      "summary": "模型返回后串行审查：可过滤越权工具调用、修正回复正文或写入 stop 中止本轮会话。",
      "listeners": [
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/Bots.ts",
          "fileShortName": "Bots.ts",
          "eventName": "session/after-model",
          "line": 2358,
          "prepend": false,
          "roleSummary": "拦截访客工具调用并校验对话思考强度上限"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/after-model",
          "line": 1248,
          "prepend": true,
          "roleSummary": "在模型返回后执行回答审查与约束校验"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/after-model",
          "line": 1266,
          "prepend": false,
          "roleSummary": "在模型返回后执行回答审查与约束校验"
        },
        {
          "pluginName": "mock-echo",
          "pluginTier": "test",
          "fileRelPath": "src/plugins/mock-echo/index.ts",
          "fileShortName": "index.ts",
          "eventName": "session/after-model",
          "line": 174,
          "prepend": false,
          "roleSummary": "测试辅助：验证关口二改写或喊停行为"
        }
      ],
      "dispatchObservers": [
        {
          "pluginName": "trace",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "line": 2222,
          "roleSummary": "经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照"
        },
        {
          "pluginName": "web-api",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "line": 1756,
          "roleSummary": "经 internal/dispatch 旁路向在线会话 SSE 流实时推送过程步骤"
        }
      ]
    },
    {
      "name": "session/before-tool",
      "section": "session",
      "dispatchKind": "serial",
      "gateLabel": "ctx.serial · 关口三",
      "emitterFileId": "tools",
      "emitterFunctionId": "tools:execute",
      "emitterFileRelPath": "src/Tools.ts",
      "emitLine": 3,
      "summary": "执行单个工具前串行拦门：写入 deny 仅拒执本次工具，写入 stop 立即终止整轮会话。",
      "listeners": [
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/Bots.ts",
          "fileShortName": "Bots.ts",
          "eventName": "session/before-tool",
          "line": 2381,
          "prepend": true,
          "roleSummary": "按访客与轮次工具策略阻断越权工具调用"
        },
        {
          "pluginName": "agent-core",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/agent-core/SessionQueue.ts",
          "fileShortName": "SessionQueue.ts",
          "eventName": "session/before-tool",
          "line": 662,
          "prepend": false,
          "roleSummary": "在结果整理轮次禁止再次派发子会话以防死循环"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/before-tool",
          "line": 1282,
          "prepend": true,
          "roleSummary": "在工具执行前参与权限与安全拦截审查"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/before-tool",
          "line": 1311,
          "prepend": false,
          "roleSummary": "在工具执行前参与权限与安全拦截审查"
        },
        {
          "pluginName": "mock-echo",
          "pluginTier": "test",
          "fileRelPath": "src/plugins/mock-echo/index.ts",
          "fileShortName": "index.ts",
          "eventName": "session/before-tool",
          "line": 181,
          "prepend": false,
          "roleSummary": "测试辅助：验证关口三 deny 拒执与 stop 喊停"
        }
      ],
      "dispatchObservers": [
        {
          "pluginName": "trace",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "line": 2222,
          "roleSummary": "经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照"
        },
        {
          "pluginName": "web-api",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "line": 1756,
          "roleSummary": "经 internal/dispatch 旁路向在线会话 SSE 流实时推送过程步骤"
        }
      ]
    },
    {
      "name": "session/after-tool",
      "section": "session",
      "dispatchKind": "serial",
      "gateLabel": "ctx.serial · 关口四",
      "emitterFileId": "sessions",
      "emitterFunctionId": "sessions:Session.executeToolCalls",
      "emitterFileRelPath": "src/Sessions.ts",
      "emitLine": 219,
      "summary": "工具产出结果入历史前串行审查：可改写/脱敏 toolDone.outcome 或写入 stop 终止后续推理。",
      "listeners": [
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/after-tool",
          "line": 1331,
          "prepend": true,
          "roleSummary": "在工具产出入历史前审查或改写输出结果"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/after-tool",
          "line": 1355,
          "prepend": false,
          "roleSummary": "在工具产出入历史前审查或改写输出结果"
        },
        {
          "pluginName": "mock-echo",
          "pluginTier": "test",
          "fileRelPath": "src/plugins/mock-echo/index.ts",
          "fileShortName": "index.ts",
          "eventName": "session/after-tool",
          "line": 188,
          "prepend": false,
          "roleSummary": "测试辅助：验证关口四改写工具结果或喊停"
        }
      ],
      "dispatchObservers": [
        {
          "pluginName": "trace",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "line": 2222,
          "roleSummary": "经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照"
        },
        {
          "pluginName": "web-api",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "line": 1756,
          "roleSummary": "经 internal/dispatch 旁路向在线会话 SSE 流实时推送过程步骤"
        }
      ]
    },
    {
      "name": "session/new-message",
      "section": "session",
      "dispatchKind": "emit",
      "gateLabel": "ctx.emit · 消息通知",
      "emitterFileId": "sessions",
      "emitterFunctionId": "sessions:Session.append",
      "emitterFileRelPath": "src/Sessions.ts",
      "emitLine": 242,
      "summary": "每当 user / assistant / toolResult 消息写入历史时异步广播，不可拦截。",
      "listeners": [
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/new-message",
          "line": 1104,
          "prepend": false,
          "roleSummary": "监听会话新增消息事件执行旁路处理"
        }
      ],
      "dispatchObservers": [
        {
          "pluginName": "trace",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "line": 2222,
          "roleSummary": "经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照"
        },
        {
          "pluginName": "web-api",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "line": 1756,
          "roleSummary": "经 internal/dispatch 旁路向在线会话 SSE 流实时推送过程步骤"
        }
      ]
    },
    {
      "name": "session/change",
      "section": "session",
      "dispatchKind": "emit",
      "gateLabel": "ctx.emit · 状态通知",
      "emitterFileId": "sessions",
      "emitterFunctionId": "sessions:Session.transition",
      "emitterFileRelPath": "src/Sessions.ts",
      "emitLine": 254,
      "summary": "会话状态在 idle / running / done / stopped / failed 间切换时广播，驱动界面实时刷新与协同流转。",
      "listeners": [
        {
          "pluginName": "collab",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/collab/Swarm.ts",
          "fileShortName": "Swarm.ts",
          "eventName": "session/change",
          "line": 720,
          "prepend": false,
          "roleSummary": "监听成员会话终态并推进蜂群汇总流转"
        },
        {
          "pluginName": "trace",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/trace/StackSpans.ts",
          "fileShortName": "StackSpans.ts",
          "eventName": "session/change",
          "line": 1039,
          "prepend": false,
          "roleSummary": "监听会话状态切换事件同步外部状态"
        },
        {
          "pluginName": "web-api",
          "pluginTier": "canonical",
          "fileRelPath": "src/plugins/web-api/index.ts",
          "fileShortName": "index.ts",
          "eventName": "session/change",
          "line": 1784,
          "prepend": false,
          "roleSummary": "向订阅前端的 SSE 流实时推送会话状态变化"
        }
      ],
      "dispatchObservers": [
        {
          "pluginName": "trace",
          "fileRelPath": "src/plugins/trace/index.ts",
          "fileShortName": "index.ts",
          "line": 2222,
          "roleSummary": "经 internal/dispatch 旁路全量采集四关口与消息事件轨迹快照"
        }
      ]
    }
  ]
};
