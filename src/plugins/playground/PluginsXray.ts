/**
 * 插件 X 光透视模块（PluginsXray.ts）：
 * 动态采集已挂载 Cordis 插件 DAG 拓扑、分层依赖关系、注册路由数、注册工具数与运行健康态快照，
 * 所有配置/错误信息强制经过 SEC-02 脱敏处理（零密钥泄露）。
 */
import type * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools } from '../../Tools.ts';
import * as security from '../../utils/Security.ts';
import type { ModelHealthSnapshot } from '../agent-core/ModelPi.ts';

/** 单个已挂载插件的静态拓扑元数据定义。 */
interface KnownPluginMeta {
  readonly layer: number;                           /** 架构分层序号（0~4，扩展插件为 5） */
  readonly layerLabel: string;                      /** 分层标签 */
  readonly summary: string;                         /** 通用开源职责简述 */
  readonly provides: readonly string[];             /** 提供的 Cordis 服务键名列表 */
  readonly dependsOn: readonly string[];            /** 强依赖前置插件名列表 */
  readonly optionalDependsOn: readonly string[];    /** 可选协同前置插件名列表 */
  readonly routePrefixes: readonly string[];        /** 归属该插件的 HTTP 路由前缀列表 */
  readonly knownTools: readonly string[];           /** 归属该插件的工具名称列表 */
}

/** 单条已解析的 Fastify HTTP 路由记录。 */
export interface XrayRouteItem {
  readonly method: string;    /** HTTP 方法（如 GET / POST） */
  readonly path: string;      /** 归一化路由路径 */
}

/** 单个服务就绪状态项。 */
export interface XrayServiceState {
  readonly name: string;      /** Cordis 服务名 */
  readonly ready: boolean;    /** 当前上下文中是否已就绪 */
}

/** 插件 X 光拓扑中的单个插件节点详情。 */
export interface XrayPluginNode {
  readonly name: string;                             /** 插件唯一标识名称 */
  readonly layer: number;                            /** 架构分层序号（0~5） */
  readonly layerLabel: string;                       /** 分层展示标签 */
  readonly summary: string;                          /** 职责说明 */
  readonly state: 'ok' | 'failed';                   /** 插件挂载状态 */
  readonly error: string;                            /** 脱敏后的失败说明（健康为空串） */
  readonly provides: readonly XrayServiceState[];    /** 提供的 Cordis 服务及就绪状态 */
  readonly dependsOn: readonly string[];             /** 实际生效的强依赖插件列表 */
  readonly optionalDependsOn: readonly string[];     /** 实际生效的可选协同插件列表 */
  readonly routeCount: number;                       /** 归属该插件的注册路由数 */
  readonly routes: readonly XrayRouteItem[];         /** 归属该插件的路由明细 */
  readonly toolCount: number;                        /** 归属该插件的工具数量 */
  readonly tools: readonly string[];                 /** 归属该插件的工具名列表 */
}

/** 插件依赖 DAG 有向边定义。 */
export interface XrayDagEdge {
  readonly from: string;                     /** 前置依赖插件名 */
  readonly to: string;                       /** 消费方插件名 */
  readonly kind: 'required' | 'optional';    /** 依赖强度（强依赖 / 可选协同） */
}

/** 插件 X 光全景拓扑与健康快照响应结构。 */
export interface PluginsXraySnapshot {
  readonly generatedAt: number;                     /** 快照生成毫秒时间戳 */
  readonly summary: {
    readonly pluginCount: number;                   /** 已挂载插件总数 */
    readonly okCount: number;                       /** 状态健康的插件数 */
    readonly failedCount: number;                   /** 挂载失败的插件数 */
    readonly routeCount: number;                    /** Fastify 注册路由总数 */
    readonly toolCount: number;                     /** 已登记唯一工具总数 */
    readonly activeSessionCount: number;            /** 当前内存中缓存的会话数 */
  };                                                         /** 全景概览统计指标 */
  readonly nodes: readonly XrayPluginNode[];                 /** 按分层排序的插件节点清单 */
  readonly edges: readonly XrayDagEdge[];                    /** 插件间拓扑有向边列表 */
  readonly unattributedRoutes: readonly XrayRouteItem[];     /** 底座或暂未归类的全局路由 */
  readonly unattributedTools: readonly string[];             /** 自定义或扩展测试工具列表 */
  readonly modelHealth: ModelHealthSnapshot | null;          /** 可选模型健康度与熔断快照 */
  readonly providers: readonly Record<string, unknown>[];    /** 脱敏后的模型供应商状态列表 */
}

/** 行内 Bearer 凭据脱敏正则。 */
const INLINE_BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 行内 sk-* 凭据脱敏正则。 */
const INLINE_SK_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 12 生产插件 + 扩展插件的拓扑与归属注册表。 */
const KNOWN_PLUGIN_META_MAP = new Map<string, KnownPluginMeta>([
  [
    'db',
    {
      layer: 0,
      layerLabel: 'L0 数据底座',
      summary: '数据库连接池、Drizzle ORM 抽象层与离线版本守卫',
      provides: ['db'],
      dependsOn: [],
      optionalDependsOn: ['resources'],
      routePrefixes: [],
      knownTools: [],
    },
  ],
  [
    'auth',
    {
      layer: 1,
      layerLabel: 'L1 认证鉴权',
      summary: '多账号登录认证、令牌会话隔离与用户权限管理',
      provides: ['auth'],
      dependsOn: ['db'],
      optionalDependsOn: [],
      routePrefixes: ['/api/auth', '/api/users'],
      knownTools: [],
    },
  ],
  [
    'security-gate',
    {
      layer: 1,
      layerLabel: 'L1 安全闸门',
      summary: '人工审批队列与低思考风险预审安全闸门',
      provides: ['decision', 'approval'],
      dependsOn: [],
      optionalDependsOn: [],
      routePrefixes: ['/api/approvals', '/api/decisions'],
      knownTools: [],
    },
  ],
  [
    'programs',
    {
      layer: 1,
      layerLabel: 'L1 托管程序',
      summary: '外部伴生程序拉起、周期探活与优雅退场清理',
      provides: ['programs'],
      dependsOn: [],
      optionalDependsOn: ['resources'],
      routePrefixes: ['/api/programs'],
      knownTools: [],
    },
  ],
  [
    'runtime-tools',
    {
      layer: 2,
      layerLabel: 'L2 运行时工具',
      summary: '工作区沙箱管理、安全文件读写、白名单命令与媒体生成',
      provides: ['workspaces', 'fileTools', 'exec', 'mediaGen'],
      dependsOn: ['security-gate'],
      optionalDependsOn: [],
      routePrefixes: ['/api/workspaces', '/api/files', '/api/exec', '/api/media/generate'],
      knownTools: [
        'list_workspaces',
        'create_workspace',
        'use_workspace',
        'read_file',
        'write_file',
        'list_dir',
        'search_files',
        'exec_cmd',
        'image_generate',
        'tts_generate',
      ],
    },
  ],
  [
    'trace',
    {
      layer: 2,
      layerLabel: 'L2 事件轨迹',
      summary: '全链路有序序列号快照、内容寻址去重与诊断旁路',
      provides: ['trace'],
      dependsOn: ['db'],
      optionalDependsOn: [],
      routePrefixes: ['/api/trace'],
      knownTools: [],
    },
  ],
  [
    'memory',
    {
      layer: 2,
      layerLabel: 'L2 记忆底座',
      summary: '轻量级全文检索引擎与向量扩展检索降级适配器',
      provides: ['memory'],
      dependsOn: ['db'],
      optionalDependsOn: ['workspaces'],
      routePrefixes: ['/api/memory'],
      knownTools: ['memory_search', 'memory_put', 'memory_get', 'memory_delete'],
    },
  ],
  [
    'ctlist',
    {
      layer: 2,
      layerLabel: 'L2 清单与任务',
      summary: '结构化清单块与多渠道幂等任务调度控制面',
      provides: ['checklist', 'tasks'],
      dependsOn: ['db'],
      optionalDependsOn: ['workspaces'],
      routePrefixes: ['/api/ctlist', '/api/checklist', '/api/tasks'],
      knownTools: ['ctlist_bid', 'task_create', 'task_update', 'task_list'],
    },
  ],
  [
    'agent-core',
    {
      layer: 3,
      layerLabel: 'L3 智能体核心',
      summary: '机器人会话分叉、多供应商模型适配与上下文缓存压缩',
      provides: ['bots', 'modelPi', 'contextFit', 'subsessions'],
      dependsOn: ['db', 'runtime-tools'],
      optionalDependsOn: ['trace'],
      routePrefixes: ['/api/bots', '/api/models', '/api/sessions/:id/subsessions'],
      knownTools: ['read_session_history', 'spawn_subsession', 'list_subsessions'],
    },
  ],
  [
    'collab',
    {
      layer: 4,
      layerLabel: 'L4 协同与评审',
      summary: '跨节点消息协同、后台并发蜂群调度与无状态多角色评审',
      provides: ['relay', 'swarm', 'personas'],
      dependsOn: ['db'],
      optionalDependsOn: ['runtime-tools', 'agent-core', 'ctlist'],
      routePrefixes: ['/api/relay', '/api/swarm', '/api/personas'],
      knownTools: [
        'relay_send',
        'relay_inbox',
        'relay_reply',
        'swarm_spawn',
        'swarm_wait',
        'swarm_abort',
        'swarm_status',
      ],
    },
  ],
  [
    'feishu',
    {
      layer: 4,
      layerLabel: 'L4 渠道接入',
      summary: '飞书长连接消息适配、配对认主与纯文本回发通道',
      provides: ['feishu'],
      dependsOn: ['agent-core'],
      optionalDependsOn: ['collab'],
      routePrefixes: ['/api/feishu'],
      knownTools: [],
    },
  ],
  [
    'web-api',
    {
      layer: 4,
      layerLabel: 'L4 Web 网关',
      summary: 'REST 接口、异步受理与实时事件流推送网关',
      provides: ['webApi'],
      dependsOn: ['runtime-tools', 'agent-core'],
      optionalDependsOn: ['trace', 'collab'],
      routePrefixes: ['/api/message', '/api/sessions', '/api/settings', '/api/peer', '/api/audio', '/api/media/inbox'],
      knownTools: [],
    },
  ],
  [
    'playground',
    {
      layer: 5,
      layerLabel: 'L5 联调诊断',
      summary: '插件拓扑 X 光透视与模型请求载荷结构化脱敏对比',
      provides: ['playground'],
      dependsOn: [],
      optionalDependsOn: ['agent-core', 'collab'],
      routePrefixes: ['/api/playground'],
      knownTools: [],
    },
  ],
]);

/** 旧细粒度兼容插件别名 -> 标准提供服务键与分层元数据。 */
const LEGACY_SERVICE_MAP = new Map<string, readonly string[]>([
  ['decision', ['decision']],
  ['approval', ['approval']],
  ['workspaces', ['workspaces']],
  ['file-tools', ['fileTools']],
  ['exec', ['exec']],
  ['bots', ['bots']],
  ['model-pi', ['modelPi']],
  ['context-fit', ['contextFit']],
  ['checklist', ['checklist']],
  ['tasks', ['tasks']],
  ['relay', ['relay']],
  ['swarm', ['swarm']],
]);

/**
 * 脱敏文本中的裸露凭据与令牌（SEC-02）。
 * @param rawText 原始文本。
 * @returns 脱敏后文本。
 */
function sanitizeTextSecrets(rawText: string): string {
  if (rawText.length === 0) return '';

  return rawText
    .replace(INLINE_BEARER_RE, '$1 ***')
    .replace(INLINE_SK_RE, '***')
    .trim();
}

/**
 * 解析 Fastify `printRoutes({ commonPrefix: true })` 输出的树状路由列表为结构化路由条目。
 * @param treeText Fastify 路由树文本。
 * @returns 规范化并去重后的路由条目数组（自动忽略与 GET 成对的 HEAD）。
 */
export function parseFastifyRouteTree(treeText: string): XrayRouteItem[] {
  if (treeText.trim().length === 0) return [];

  const prefixStack: string[] = [];
  const routes: XrayRouteItem[] = [];
  const seenKeys = new Set<string>();
  const lines = treeText.split(/\r?\n/u);

  for (const rawLine of lines) {
    const markerIdx = Math.max(rawLine.indexOf('├── '), rawLine.indexOf('└── '));
    if (markerIdx < 0) {
      continue;
    }

    const depth = Math.floor(markerIdx / 4);
    const body = rawLine.slice(markerIdx + 4).trim();
    const methodsMatch = /^(.*?)\s+\(([^)]+)\)$/u.exec(body);
    let segment = body;
    let methodList: string[] = [];
    if (methodsMatch !== null) {
      segment = methodsMatch[1].trim();
      methodList = methodsMatch[2]
        .split(',')
        .map((m) => m.trim().toUpperCase())
        .filter((m) => m.length > 0);
    }

    prefixStack.length = depth;
    prefixStack[depth] = segment;
    let fullPath = prefixStack.join('');
    if (!fullPath.startsWith('/')) {
      fullPath = `/${fullPath}`;
    }
    fullPath = fullPath.replace(/\/{2,}/gu, '/');

    if (methodList.length === 0) {
      continue;
    }

    const hasGet = methodList.includes('GET');
    for (const methodName of methodList) {
      if (methodName === 'HEAD' && hasGet) {
        continue;
      }
      const dedupKey = `${methodName} ${fullPath}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        routes.push({ method: methodName, path: fullPath });
      }
    }
  }

  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

/**
 * 从 Fastify HTTP 实例安全采集所有已注册路由列表。
 * @param server 可选 JimuHttpServer 实例。
 * @returns 已解析的路由条目列表。
 */
function collectServerRoutes(server: JimuHttpServer | undefined): XrayRouteItem[] {
  if (server === undefined) return [];

  try {
    const fastifyApp = server.getFastify();
    const treeText = fastifyApp.printRoutes({ commonPrefix: true });
    return parseFastifyRouteTree(treeText);
  } catch {
    return [];
  }
}

/**
 * 收集 Tools 骨架服务中跨全部常用会话类型的唯一工具名列表。
 * @param toolsSvc 可选 Tools 服务实例。
 * @returns 按字母升序排列的唯一工具名列表。
 */
function collectRegisteredToolNames(toolsSvc: Tools | undefined): string[] {
  if (toolsSvc === undefined) return [];

  const uniqueTools = new Set<string>();
  for (const kind of ['front', 'work', 'background', 'guest'] as const) {
    for (const toolSummary of toolsSvc.listForKind(kind)) {
      uniqueTools.add(toolSummary.name);
    }
  }
  return [...uniqueTools].sort((a, b) => a.localeCompare(b));
}

/**
 * 判定单个路由路径是否归属某个插件的前缀规则（精确匹配或斜杠子路径匹配）。
 * @param routePath 归一化路由路径。
 * @param prefixes 插件路由前缀数组。
 * @returns 命中返回 true。
 */
function matchesPluginRoutePrefixes(routePath: string, prefixes: readonly string[]): boolean {
  for (const prefix of prefixes) {
    if (routePath === prefix || routePath.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/** 运行时插件挂载状态简表条目。 */
interface PluginMountStatus {
  readonly state: 'ok' | 'failed';    /** 挂载结果状态 */
  readonly error: string;             /** 脱敏后的错误文本 */
}

/** Cordis 上下文中允许按名索引的字符串服务键联合。 */
type ContextServiceNameKey = Extract<keyof cordis.Context, string>;

/**
 * 判断指定服务键在当前 Cordis 上下文中是否已就绪挂载。
 * @param ctx Cordis 运行时上下文。
 * @param serviceName 服务键名。
 * @returns 已就绪返回 true。
 */
function isContextServiceReady(ctx: cordis.Context, serviceName: string): boolean {
  return ctx.get(serviceName as ContextServiceNameKey) !== undefined;
}

/**
 * 构建当前运行时已挂载插件 DAG 拓扑、路由数、工具数与脱敏健康态全景快照。
 * @param input Cordis 上下文句柄与可选 HTTP 服务实例（`#783` 单对象入参）。
 * @returns 全量脱敏后的插件 X 光快照。
 */
export function buildPluginsXraySnapshot(input: {
  readonly ctx: cordis.Context;         /** Cordis 运行时上下文 */
  readonly server?: JimuHttpServer;     /** 可选关联 Fastify HTTP 服务实例 */
}): PluginsXraySnapshot {
  const { ctx, server } = input;
  const resourcesSvc = ctx.get('resources');
  const toolsSvc = ctx.get('tools');
  const sessionsSvc = ctx.get('sessions');
  const modelPiSvc = ctx.get('modelPi');

  //M 1. 收集已挂载插件状态表（若插件名缺失则从配置清单或已挂载扩展服务兜底补齐）。
  const statusMap = new Map<string, PluginMountStatus>();
  if (resourcesSvc !== undefined) {
    for (const item of resourcesSvc.pluginStatus) {
      statusMap.set(item.name, {
        state: item.state,
        error: sanitizeTextSecrets(item.error),
      });
    }
    if (statusMap.size === 0) {
      for (const cfgItem of resourcesSvc.config.plugins) {
        statusMap.set(cfgItem.name, { state: 'ok', error: '' });
      }
    }
  }
  if (ctx.get('playground') !== undefined && !statusMap.has('playground')) {
    statusMap.set('playground', { state: 'ok', error: '' });
  }

  const allRoutes = collectServerRoutes(server);
  const allTools = collectRegisteredToolNames(toolsSvc);
  const attributedRouteKeys = new Set<string>();
  const attributedToolNames = new Set<string>();
  const mountedSet = new Set(statusMap.keys());

  //M 2. 逐个构建插件节点详情并归集所属路由、工具与服务就绪态。
  const nodes: XrayPluginNode[] = [];
  for (const [pluginName, mountInfo] of statusMap.entries()) {
    const knownMeta = KNOWN_PLUGIN_META_MAP.get(pluginName);
    let providesKeys: readonly string[] = knownMeta?.provides ?? LEGACY_SERVICE_MAP.get(pluginName) ?? [];
    if (providesKeys.length === 0 && isContextServiceReady(ctx, pluginName)) {
      providesKeys = [pluginName];
    }

    const provides: XrayServiceState[] = providesKeys.map((svcKey) => ({
      name: svcKey,
      ready: isContextServiceReady(ctx, svcKey),
    }));

    const routePrefixes = knownMeta?.routePrefixes ?? [];
    const matchedRoutes: XrayRouteItem[] = [];
    for (const routeItem of allRoutes) {
      if (matchesPluginRoutePrefixes(routeItem.path, routePrefixes)) {
        matchedRoutes.push(routeItem);
        attributedRouteKeys.add(`${routeItem.method} ${routeItem.path}`);
      }
    }

    const knownToolsSet = new Set(knownMeta?.knownTools ?? []);
    const matchedTools: string[] = [];
    for (const toolName of allTools) {
      if (knownToolsSet.has(toolName)) {
        matchedTools.push(toolName);
        attributedToolNames.add(toolName);
      }
    }

    const dependsOn = (knownMeta?.dependsOn ?? []).filter((dep) => mountedSet.has(dep));
    const optionalDependsOn = (knownMeta?.optionalDependsOn ?? []).filter((dep) => mountedSet.has(dep));

    nodes.push({
      name: pluginName,
      layer: knownMeta?.layer ?? 5,
      layerLabel: knownMeta?.layerLabel ?? 'L5 扩展模块',
      summary: knownMeta?.summary ?? `${pluginName} 插件模块`,
      state: mountInfo.state,
      error: mountInfo.error,
      provides,
      dependsOn,
      optionalDependsOn,
      routeCount: matchedRoutes.length,
      routes: matchedRoutes,
      toolCount: matchedTools.length,
      tools: matchedTools,
    });
  }

  nodes.sort((a, b) => a.layer - b.layer || a.name.localeCompare(b.name));

  //M 3. 生成已挂载插件间的有向依赖边清单（供前端可视化渲染 DAG）。
  const edges: XrayDagEdge[] = [];
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      edges.push({ from: dep, to: node.name, kind: 'required' });
    }
    for (const optDep of node.optionalDependsOn) {
      edges.push({ from: optDep, to: node.name, kind: 'optional' });
    }
  }

  const unattributedRoutes = allRoutes.filter((r) => !attributedRouteKeys.has(`${r.method} ${r.path}`));
  const unattributedTools = allTools.filter((t) => !attributedToolNames.has(t));

  let okCount = 0;
  let failedCount = 0;
  for (const node of nodes) {
    if (node.state === 'ok') {
      okCount += 1;
    }
    if (node.state === 'failed') {
      failedCount += 1;
    }
  }

  let modelHealth: ModelHealthSnapshot | null = null;
  let providers: Array<Record<string, unknown>> = [];
  if (modelPiSvc !== undefined) {
    modelHealth = modelPiSvc.getModelHealthSnapshot();
    providers = modelPiSvc.getProvidersSnapshot();
  }

  const rawSnapshot: PluginsXraySnapshot = {
    generatedAt: Date.now(),
    summary: {
      pluginCount: nodes.length,
      okCount,
      failedCount,
      routeCount: allRoutes.length,
      toolCount: allTools.length,
      activeSessionCount: sessionsSvc?.list().length ?? 0,
    },
    nodes,
    edges,
    unattributedRoutes,
    unattributedTools,
    modelHealth,
    providers,
  };

  //G 强制全局二次过 SEC-02 脱敏，确保快照响应绝不泄露任何密钥或口令哈希。
  return security.maskSecretKeys(rawSnapshot) as PluginsXraySnapshot;
}
