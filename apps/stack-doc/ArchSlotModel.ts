/**
 * JimuBots #371 Stack-Doc v7「核心底座 + 插件插槽总览板」纯数据建模层（apps/stack-doc/ArchSlotModel.ts）：
 * 1. 将构建期 AST 提取的 `StackDocArchitectureOverview` 与运行时合流链结合，构建 4 文件纯总线视图与 3 组插件插槽矩阵；
 * 2. 精确标注每组职责（外部渠道 / 核心与能力 / 观测与调试），突出 `security-gate` 挂在 `session/before-tool` 的可剥离前置关口特性；
 * 3. 计算每个插件在 `启动链路` 与 `对话链路` 中命中的节点列表与运行时实测状态，支持一键展开查看与跳转筛选。
 */
import type {
  StackDocArchitectureOverview,
  StackDocBundle,
  StackDocChainId,
  StackDocNode,
  StackDocPluginSlotInfo,
  StackDocSkeletonFileInfo,
} from '../../src/types/StackDoc.ts';

/** 插件插槽三大职责分组键。 */
export type PluginSlotGroupKey = 'channels' | 'core_capabilities' | 'observability_dev';

/** 核心骨架单文件卡片展示模型。 */
export interface CoreSkeletonCardModel {
  readonly file: string;           /** 相对路径，如 src/Main.ts */
  readonly shortName: string;      /** 短文件名，如 Main.ts */
  readonly roleTitle: string;      /** 中文短职责标题 */
  readonly roleSummary: string;    /** 中文一句话总线职责 */
  readonly pureLines: number;      /** 实时纯代码行数 */
  readonly rawLines: number;       /** 含注释总行数 */
}

/** 核心关口流转节点展示模型。 */
export interface CoreGateBadgeModel {
  readonly eventName: string;      /** 关口事件名 */
  readonly orderLabel: string;     /** 序号标签，如 关口 ① */
  readonly title: string;          /** 中文通俗名称 */
  readonly detail: string;         /** 一句话作用说明 */
  readonly highlightNote: string;  /** 可选高亮提示（如 security-gate 可剥离前置关口） */
  readonly attachedPlugins: readonly string[]; /** 挂载在该关口上的生产插件列表 */
}

/** 插件在调用链中匹配到的节点轻量摘要。 */
export interface PluginChainNodeMatch {
  readonly chainId: StackDocChainId; /** 所属链路（boot / turn） */
  readonly nodeId: string;           /** 节点唯一 ID */
  readonly symbol: string;           /** 函数/符号名 */
  readonly file: string;             /** 源码相对路径 */
  readonly startLine: number;        /** 源码起始行 */
  readonly eventName: string;        /** 关联事件或关口名 */
  readonly docSummary: string;       /** 中文用途说明 */
  readonly executed: boolean;        /** 运行时是否真实执行过 */
}

/** 单个插件插槽卡片完整展示模型。 */
export interface PluginSlotCardModel {
  readonly name: string;                                  /** 插件唯一名 */
  readonly group: PluginSlotGroupKey;                     /** 所属 3 大插槽分组 */
  readonly roleBadge: string;                             /** 简明中文定位标签（如 仓库 / Bot·模型·上下文） */
  readonly highlightCallout: string;                      /** 可选架构亮点标注（如可剥离前置关口） */
  readonly version: string;                               /** 语义版本号 */
  readonly layer: string;                                 /** 架构分层（L0~L4 / ext） */
  readonly summary: string;                               /** 中文一句话职责说明 */
  readonly gates: readonly string[];                      /** 挂载的核心关口列表 */
  readonly services: readonly string[];                   /** 提供的服务名列表 */
  readonly events: readonly string[];                     /** 监听的事件名列表 */
  readonly emittedEvents: readonly string[];              /** 发射的事件名列表 */
  readonly routeCount: number;                            /** 注册路由数 */
  readonly toolCount: number;                             /** 注册工具数 */
  readonly lifecycle: string;                             /** 生命周期模式 */
  readonly isRuntimeLoaded: boolean;                      /** 运行时是否已观测到挂载 */
  readonly bootMatches: readonly PluginChainNodeMatch[];  /** 启动链路中的关联节点 */
  readonly turnMatches: readonly PluginChainNodeMatch[];  /** 对话链路中的关联节点 */
}

/** 单个插件插槽分组渲染模型。 */
export interface PluginSlotGroupModel {
  readonly key: PluginSlotGroupKey;                  /** 分组键 */
  readonly title: string;                            /** 中文组标题 */
  readonly subtitle: string;                         /** 一句话组定位说明 */
  readonly plugins: readonly PluginSlotCardModel[];  /** 组内有序插件卡片列表 */
}

/** 完整的「核心底座 + 插件插槽总览板」渲染模型。 */
export interface ArchOverviewModel {
  readonly skeletonBudget: number;                          /** 四件套纯代码红线预算（600） */
  readonly skeletonPureTotal: number;                       /** 四件套当前纯代码总行数 */
  readonly skeletonRawTotal: number;                        /** 四件套含注释总行数 */
  readonly skeletonFiles: readonly CoreSkeletonCardModel[]; /** 4 个核心骨架文件卡片 */
  readonly coreGates: readonly CoreGateBadgeModel[];        /** 4 大核心关口流转模型 */
  readonly coreBroadcasts: readonly string[];               /** 会话生命周期广播事件 */
  readonly groups: readonly PluginSlotGroupModel[];         /** 3 组插件插槽矩阵 */
  readonly totalPluginCount: number;                        /** 生产插件总数 */
  readonly loadedPluginCount: number;                       /** 运行时观测到的已加载插件数 */
  readonly hasRuntimeObservation: boolean;                  /** 当前数据包是否包含运行时加载观测 */
}

/** 内置插件插槽分组与中文定位词典（配合 AST 契约补全人话标签，零截断）。 */
interface PluginSlotDisplayMeta {
  readonly group: PluginSlotGroupKey;   /** 所属插槽大组 */
  readonly order: number;               /** 组内固定展示顺序 */
  readonly roleBadge: string;           /** 简明中文定位标签 */
  readonly highlightCallout: string;    /** 架构亮点说明 */
  readonly fallbackSummary: string;     /** 旧快照无 architecture 时的中文兜底说明 */
}

/** 四件套核心骨架中文定位词典。 */
const CORE_SKELETON_META: Readonly<Record<string, { readonly shortName: string; readonly roleTitle: string; readonly roleSummary: string }>> = {
  'src/Main.ts': {
    shortName: 'Main.ts',
    roleTitle: '启动与插件装配总线',
    roleSummary: '解析 CLI 参数、创建 Cordis 容器、按依赖拓扑挂载插件并依次触发 http/register 与 ready',
  },
  'src/Resources.ts': {
    shortName: 'Resources.ts',
    roleTitle: '配置与数据根总线',
    roleSummary: '统一管理运行数据目录、config.yaml 读取、热重载广播与插件挂载状态表',
  },
  'src/Sessions.ts': {
    shortName: 'Sessions.ts',
    roleTitle: '会话主循环与关口总线',
    roleSummary: '驱动模型推理/工具调用步进循环，按序过审核心关口并广播新消息与每轮终态收口',
  },
  'src/Tools.ts': {
    shortName: 'Tools.ts',
    roleTitle: '工具注册与前置闸门总线',
    roleSummary: '维护统一工具注册表，在工具真实执行前必经 session/before-tool 安全前置关口',
  },
};

/** 核心四关口中文说明词典（严格对齐 src/Sessions.ts 与 src/Tools.ts 真实事件名）。 */
const CORE_GATE_META: readonly {
  readonly eventName: string;
  readonly orderLabel: string;
  readonly title: string;
  readonly detail: string;
  readonly highlightNote: string;
}[] = [
  {
    eventName: 'session/before-model',
    orderLabel: '关口 ①',
    title: '调模型前',
    detail: '注入系统提示词、裁剪上下文窗口并调用模型插件产出回答',
    highlightNote: '',
  },
  {
    eventName: 'session/after-model',
    orderLabel: '关口 ②',
    title: '模型返回后',
    detail: '审查模型原始输出、检查协议块并在入历史前执行后处理或拦停',
    highlightNote: '',
  },
  {
    eventName: 'session/before-tool',
    orderLabel: '关口 ③',
    title: '执行工具前',
    detail: '校验工具权限、硬红线与人工/自动审批，可拒绝单次调用或叫停整轮',
    highlightNote: 'security-gate 可剥离前置安全关口挂载位',
  },
  {
    eventName: 'session/after-tool',
    orderLabel: '关口 ④',
    title: '工具返回后',
    detail: '审查、脱敏或裁剪工具输出文本，确认安全后再写入会话消息历史',
    highlightNote: '',
  },
];

/** 三大插件插槽分组元信息。 */
const SLOT_GROUP_DEFINITIONS: readonly {
  readonly key: PluginSlotGroupKey;
  readonly title: string;
  readonly subtitle: string;
}[] = [
  {
    key: 'channels',
    title: '外部渠道插槽（Channels）',
    subtitle: '负责与 Web 前端、飞书企业应用及远端友机节点之间的消息收发与推流',
  },
  {
    key: 'core_capabilities',
    title: '核心与能力插槽（Core & Capabilities）',
    subtitle: '数据仓库、Bot/模型/上下文内核、工具执行、可剥离安全关口、记忆/协同/清单/托管程序',
  },
  {
    key: 'observability_dev',
    title: '观测与调试插槽（Observability & Dev）',
    subtitle: '多账号认证鉴权、全量事件轨迹录制、架构透视与调用栈实时调试',
  },
];

/** 14 个生产插件分组归类与人话定位表。 */
const PLUGIN_DISPLAY_META: Readonly<Record<string, PluginSlotDisplayMeta>> = {
  'web-api': {
    group: 'channels',
    order: 1,
    roleBadge: '前端渠道收发',
    highlightCallout: '负责与 Web/桌面端前端 HTTP/SSE 实时收发与待阅回复确认',
    fallbackSummary: '纯后端管理与对话 JSON API、SSE 实时推流、待阅回复确认与桌面通知路由插件',
  },
  feishu: {
    group: 'channels',
    order: 2,
    roleBadge: '飞书渠道收发',
    highlightCallout: '负责与飞书长连接事件接收、配对认主及分段回发/文件发送',
    fallbackSummary: '飞书单/多应用长连接渠道单入口路由、配对认主、分段回发与文件/撤回工具插件',
  },
  'peer-node': {
    group: 'channels',
    order: 3,
    roleBadge: '远程节点收发',
    highlightCallout: '负责与远端友机节点反向 WebSocket 隧道收发与受控远程工具转发',
    fallbackSummary: 'Hub-and-Spoke 远端友机节点安全互联、反向 WebSocket 隧道与受控远程工具扩展插件',
  },
  db: {
    group: 'core_capabilities',
    order: 1,
    roleBadge: '仓库',
    highlightCallout: '',
    fallbackSummary: '方言无关异步数据库基座（SQLite / MySQL 驱动、schema_version 校验与事务）',
  },
  'agent-core': {
    group: 'core_capabilities',
    order: 2,
    roleBadge: 'Bot / 模型 / 上下文',
    highlightCallout: '',
    fallbackSummary: '智能体核心统一插件（bots + genes + contextFit + modelPi + subsessions）',
  },
  'runtime-tools': {
    group: 'core_capabilities',
    order: 3,
    roleBadge: '运行时工具箱',
    highlightCallout: '',
    fallbackSummary: '运行时安全工具统一插件（workspaces + fileTools + exec + mediaGen + vision）',
  },
  'security-gate': {
    group: 'core_capabilities',
    order: 4,
    roleBadge: '可剥离前置关口',
    highlightCallout: '挂在 session/before-tool 的可剥离前置安全关口：独立拦截硬红线与人工/JEV 审批',
    fallbackSummary: '前置事件安全审批守门员：session/before-tool 关口拦截 + Layer-1 硬红线 + decision 预审 + approval 放行',
  },
  memory: {
    group: 'core_capabilities',
    order: 5,
    roleBadge: '长期记忆',
    highlightCallout: '',
    fallbackSummary: 'FTS5 轻量记忆底座、标签检索、SEC-02 脱敏与 jimumem VGR 优雅降级插件',
  },
  collab: {
    group: 'core_capabilities',
    order: 6,
    roleBadge: '多机协同',
    highlightCallout: '',
    fallbackSummary: '多机协同与评审统一插件（relay 跨机中继 + personas 评审 + fastDecision）',
  },
  ctlist: {
    group: 'core_capabilities',
    order: 7,
    roleBadge: '清单与任务',
    highlightCallout: '',
    fallbackSummary: '统一内容清单与任务控制面插件（checklist 零库 JSON 清单 + tasks 数据库任务面）',
  },
  programs: {
    group: 'core_capabilities',
    order: 8,
    roleBadge: '托管程序',
    highlightCallout: '',
    fallbackSummary: '外部托管程序拉起、探活优先双模管理、周期健康巡检与同生共死清理插件',
  },
  auth: {
    group: 'observability_dev',
    order: 1,
    roleBadge: '身份鉴权',
    highlightCallout: '',
    fallbackSummary: '多账号 scrypt 认证、令牌会话隔离、防暴破限流与用户管理 REST 插件',
  },
  trace: {
    group: 'observability_dev',
    order: 2,
    roleBadge: '全量追踪',
    highlightCallout: '',
    fallbackSummary: '全量内外事件 seq 轨迹录制、SHA-256 快照去重、脱敏观测与架构快照插件',
  },
  playground: {
    group: 'observability_dev',
    order: 3,
    roleBadge: '调试与透视',
    highlightCallout: '',
    fallbackSummary: 'Playground 插件 DAG X 光透视与积木栈（Stack-Doc）实时合流诊断扩展插件',
  },
};

/**
 * 判断调用栈节点是否归属于指定插件（基于文件路径、锚点路径或插件挂载循环实例名）。
 * @param node 待检测调用栈节点。
 * @param pluginName 目标插件名称。
 * @returns 命中返回 true。
 */
export function isNodeMatchingPlugin(node: StackDocNode, pluginName: string): boolean {
  const normFile = node.file.replaceAll('\\', '/');
  if (normFile.includes(`src/plugins/${pluginName}/`)) return true;
  if (node.anchorId.includes(`/${pluginName}/`)) return true;
  if (node.anchorId.endsWith(`/plugin-mount-loop/${pluginName}`)) return true;
  if (node.symbol === pluginName && node.anchorId.includes('plugin-mount-loop')) return true;

  return false;
}

/**
 * 从数据包 `boot` 链中提取运行时观测到的已挂载插件集合。
 * @param bundle 完整调用栈数据包。
 * @returns 已加载插件名集合与是否具备运行时观测标志。
 */
export function extractRuntimeLoadedPlugins(bundle: StackDocBundle): {
  readonly loadedSet: ReadonlySet<string>;
  readonly hasObservation: boolean;
} {
  const loaded = new Set<string>();
  const bootChain = bundle.chains.find((chain) => chain.chainId === 'boot');
  if (bootChain === undefined) return { loadedSet: loaded, hasObservation: false };

  let observedMountLoop = false;
  for (const node of bootChain.nodes) {
    if (!node.anchorId.includes('plugin-mount-loop/')) {
      continue;
    }
    const executed = node.evidenceSource !== 'static_ast' && node.runtimeEvidence?.status !== 'not_observed';
    if (executed) {
      observedMountLoop = true;
      const tail = node.anchorId.split('plugin-mount-loop/')[1] ?? '';
      const name = tail.split('/')[0] ?? '';
      if (name.length > 0) {
        loaded.add(name);
      }
    }
  }
  return { loadedSet: loaded, hasObservation: observedMountLoop };
}

/**
 * 当旧版导入快照不含 `bundle.architecture` 时，构造一份兜底骨架与插件插槽结构。
 * @returns 兜底总览对象。
 */
function buildFallbackArchitectureOverview(): StackDocArchitectureOverview {
  const skeletonFiles: StackDocSkeletonFileInfo[] = Object.keys(CORE_SKELETON_META).map((file) => ({
    file,
    pureLines: 0,
    rawLines: 0,
  }));
  const plugins: StackDocPluginSlotInfo[] = Object.entries(PLUGIN_DISPLAY_META).map(([name, meta]) => ({
    name,
    version: '-',
    layer: meta.group === 'channels' ? 'L4' : 'L2',
    summary: meta.fallbackSummary,
    gates: name === 'security-gate' ? ['session/before-tool'] : [],
    services: [],
    events: [],
    emittedEvents: [],
    routeCount: 0,
    toolCount: 0,
    lifecycle: 'restart-only',
  }));
  return {
    skeletonBudget: 600,
    skeletonPureTotal: 0,
    skeletonRawTotal: 0,
    skeletonFiles,
    coreGates: CORE_GATE_META.map((item) => item.eventName),
    coreBroadcasts: ['session/new-message', 'session/change'],
    plugins,
  };
}

/**
 * 基于完整 `StackDocBundle` 组装「核心底座 + 插件插槽总览板」渲染模型。
 * @param bundle 当前加载的调用栈数据包（实时、离线静态或导入快照均可）。
 * @returns 结构化的 `ArchOverviewModel`。
 */
export function buildArchOverviewModel(bundle: StackDocBundle): ArchOverviewModel {
  const arch = bundle.architecture ?? buildFallbackArchitectureOverview();
  const { loadedSet, hasObservation } = extractRuntimeLoadedPlugins(bundle);

  const bootChain = bundle.chains.find((chain) => chain.chainId === 'boot');
  const turnChain = bundle.chains.find((chain) => chain.chainId === 'turn');

  //M 1. 组装 4 文件核心骨架卡片模型。
  const skeletonFiles: CoreSkeletonCardModel[] = arch.skeletonFiles.map((item) => {
    const meta = CORE_SKELETON_META[item.file] ?? {
      shortName: item.file.split('/').pop() ?? item.file,
      roleTitle: '核心骨架模块',
      roleSummary: '核心总线骨架源码文件',
    };
    return {
      file: item.file,
      shortName: meta.shortName,
      roleTitle: meta.roleTitle,
      roleSummary: meta.roleSummary,
      pureLines: item.pureLines,
      rawLines: item.rawLines,
    };
  });

  //M 2. 统计每个核心关口挂载的生产插件清单。
  const pluginsByGate = new Map<string, string[]>();
  for (const plugin of arch.plugins) {
    for (const gate of plugin.gates) {
      const list = pluginsByGate.get(gate) ?? [];
      list.push(plugin.name);
      pluginsByGate.set(gate, list);
    }
  }
  const coreGates: CoreGateBadgeModel[] = CORE_GATE_META.map((item) => ({
    ...item,
    attachedPlugins: pluginsByGate.get(item.eventName) ?? [],
  }));

  //M 3. 按 3 大插槽组归类所有生产插件，并收集每个插件在双链中的命中节点。
  const groupedCards = new Map<PluginSlotGroupKey, PluginSlotCardModel[]>([
    ['channels', []],
    ['core_capabilities', []],
    ['observability_dev', []],
  ]);

  const collectMatches = (
    chain: { readonly chainId: StackDocChainId; readonly nodes: readonly StackDocNode[] } | undefined,
    pluginName: string,
  ): PluginChainNodeMatch[] => {
    if (chain === undefined) return [];

    const out: PluginChainNodeMatch[] = [];
    for (const node of chain.nodes) {
      if (!isNodeMatchingPlugin(node, pluginName)) {
        continue;
      }
      out.push({
        chainId: chain.chainId,
        nodeId: node.id,
        symbol: node.symbol,
        file: node.file,
        startLine: node.startLine,
        eventName: node.eventName,
        docSummary: node.docSummary,
        executed: node.evidenceSource !== 'static_ast' && node.runtimeEvidence?.status !== 'not_observed',
      });
    }
    return out;
  };

  for (const plugin of arch.plugins) {
    const display = PLUGIN_DISPLAY_META[plugin.name];
    let groupKey: PluginSlotGroupKey = 'core_capabilities';
    if (display !== undefined) {
      groupKey = display.group;
    } else if (plugin.layer === 'L4') {
      groupKey = 'channels';
    } else if (plugin.layer === 'ext') {
      groupKey = 'observability_dev';
    }

    const card: PluginSlotCardModel = {
      name: plugin.name,
      group: groupKey,
      roleBadge: display?.roleBadge ?? `${plugin.layer} 插件`,
      highlightCallout: display?.highlightCallout ?? '',
      version: plugin.version,
      layer: plugin.layer,
      summary: plugin.summary.length > 0 ? plugin.summary : (display?.fallbackSummary ?? '功能插件模块'),
      gates: plugin.gates,
      services: plugin.services,
      events: plugin.events,
      emittedEvents: plugin.emittedEvents,
      routeCount: plugin.routeCount,
      toolCount: plugin.toolCount,
      lifecycle: plugin.lifecycle,
      isRuntimeLoaded: loadedSet.has(plugin.name),
      bootMatches: collectMatches(bootChain, plugin.name),
      turnMatches: collectMatches(turnChain, plugin.name),
    };
    groupedCards.get(groupKey)?.push(card);
  }

  const groups: PluginSlotGroupModel[] = SLOT_GROUP_DEFINITIONS.map((def) => {
    const list = groupedCards.get(def.key) ?? [];
    list.sort((a, b) => {
      const ordA = PLUGIN_DISPLAY_META[a.name]?.order ?? 999;
      const ordB = PLUGIN_DISPLAY_META[b.name]?.order ?? 999;
      if (ordA !== ordB) return ordA - ordB;

      return a.name.localeCompare(b.name);
    });
    return {
      key: def.key,
      title: def.title,
      subtitle: def.subtitle,
      plugins: list,
    };
  });

  const loadedPluginCount = arch.plugins.filter((p) => loadedSet.has(p.name)).length;

  return {
    skeletonBudget: arch.skeletonBudget,
    skeletonPureTotal: arch.skeletonPureTotal,
    skeletonRawTotal: arch.skeletonRawTotal,
    skeletonFiles,
    coreGates,
    coreBroadcasts: arch.coreBroadcasts,
    groups,
    totalPluginCount: arch.plugins.length,
    loadedPluginCount,
    hasRuntimeObservation: hasObservation,
  };
}
