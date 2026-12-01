/**
 * JimuBots #266 调用栈分层文档双链（boot / turn）结构清单与节点装配器（scripts/stackdoc/StackDocManifest.ts）：
 * 1. 清单仅声明根符号、调用骨架与事件名，严禁手写行号或手写描述文本；
 * 2. 所有行号、函数签名与 JSDoc / Rust `///` 摘要全部由 `TsCallTree` 与 `RustDocScanner` 实时抽取；
 * 3. 自动挂载 `src/plugins/**` 中通过 AST 发现的全部关口/广播监听器，形成零漂移的完整层级树。
 */
import type {
  StackDocChain,
  StackDocChainId,
  StackDocDispatchMode,
  StackDocExecKind,
  StackDocNode,
  StackDocRepeat,
} from '../../src/types/StackDoc.ts';
import * as paramDiff from '../../src/utils/ParamDiff.ts';
import type { RustFunctionItem } from './RustDocScanner.ts';
import type { TsEventListenerRecord, TsProjectAnalysis, TsSymbolRecord } from './TsCallTree.ts';

/** 内部构建中的静态节点。 */
interface DraftNode {
  readonly id: string;                           /** 实例/锚点 ID */
  readonly anchorId: string;                     /** 不含行号的静态锚点 ID */
  readonly parentId: string;                     /** 父节点 ID */
  readonly childIds: string[];                   /** 有序子节点 ID */
  depth: number;                                 /** 节点深度 */
  readonly order: number;                        /** 同级序号 */
  readonly execKind: StackDocExecKind;           /** 执行语义 */
  readonly dispatchMode: StackDocDispatchMode;   /** Cordis 派发方式 */
  readonly parallelGroupId: string;              /** 并行分组 ID */
  readonly eventName: string;                    /** 事件名 */
  readonly gateOrder?: number;                   /** 四关口序号 */
  readonly file: string;                         /** 相对文件路径 */
  readonly startLine: number;                    /** 声明起始行 */
  readonly endLine: number;                      /** 声明结束行 */
  readonly symbol: string;                       /** 符号限定名 */
  readonly signature: string;                    /** 签名 */
  readonly docSummary: string;                   /** 抽取或补充的 1 行中文用途说明 */
  readonly docFull: string;                      /** 完整中文函数说明（供右侧检视面板展示） */
  readonly repeat: StackDocRepeat | null;        /** 循环或动态列表模板 */
}

/** 构造一条调用链的辅助上下文。 */
interface ChainBuilderContext {
  readonly chainId: StackDocChainId;                        /** 当前链标识 */
  readonly tsAnalysis: TsProjectAnalysis;                   /** TS 静态 AST 分析结果 */
  readonly rustBySymbol: ReadonlyMap<string, RustFunctionItem>; /** Rust 符号索引 */
  readonly nodeMap: Map<string, DraftNode>;                 /** 节点映射表 */
  readonly rootIds: string[];                               /** 根节点列表 */
  readonly missingAnchors: string[];                        /** 未能从源码解析到的清单符号 */
}

/** 单节点追加参数。 */
interface AddNodeSpec {
  readonly anchorId: string;                     /** 静态锚点 ID */
  readonly parentId: string;                     /** 父节点 ID（根为空串） */
  readonly execKind: StackDocExecKind;           /** 执行语义 */
  readonly dispatchMode: StackDocDispatchMode;   /** 派发模式 */
  readonly parallelGroupId?: string;             /** 并行组 ID */
  readonly eventName?: string;                   /** 事件名 */
  readonly gateOrder?: number;                   /** 关口序号 */
  readonly file: string;                         /** 目标文件相对路径 */
  readonly symbol: string;                       /** 目标符号名 */
  readonly rustLookup?: boolean;                 /** 为 true 时从 Rust 符号表查找 */
  readonly repeat?: StackDocRepeat | null;       /** 循环/动态列表模板 */
  readonly overrideSignature?: string;           /** 仅用于虚拟容器节点的签名展示 */
  readonly fallbackDoc?: string;                 /** 仅当源码 AST 未提供注释时的精准中文用途兜底 */
}

/** Rust 壳层监督器源码相对路径。 */
export const RUST_SUPERVISOR_REL_PATH = 'apps/shell/src-tauri/src/supervisor.rs';

/** 针对无注释源码锚点与合成关口容器的精准中文说明兜底表（严禁任何节点出现空白说明）。 */
const FALLBACK_DOC_BY_ANCHOR: Readonly<Record<string, string>> = {
  'boot/supervisor.rs#parse_cli_args': '校验并解析 Rust 桌面壳启动 CLI 参数（--data / --port / --tray 等）',
  'boot/supervisor.rs#BackendSupervisor::watch_loop': 'Rust 桌面壳后台监督主循环：探测端口、拉起后端并监控健康与自动重启',
  'boot/supervisor.rs#BackendSupervisor::build_trial_command': '构造后端候选版本的预检试跑命令（隔离试跑端口验证新版本可用性）',
  'boot/supervisor.rs#BackendSupervisor::spawn_backend': '拉起 JimuBots 后端子进程（传入 serve、--data 与 --port 启动参数）',
  'boot/src/Main.ts#isMainEntry': '判断当前文件是否作为 CLI 主进程直接运行，若是则触发 runMain 启动入口',
  'boot/src/Main.ts#plugin-mount-loop': '按拓扑依赖顺序逐个挂载已启用的内置插件，并记录 pluginStatus 挂载结果',
  'boot/gate:http/register': '串行触发 http/register 关口，让各插件在监听端口前向 Fastify 注册 HTTP/SSE 路由',
  'boot/event:ready': '广播 ready 开工事件，通知飞书、巡检、协作与追踪等插件启动后台长连接与就绪采集',
  'turn/event:session/new-message~user': '广播用户消息入历史通知（session/new-message: user），触发落库与轨迹采集',
  'turn/event:session/change~running': '广播会话进入运行态通知（session/change: running），开启本轮推理状态追踪',
  'turn/gate:session/before-model': '关口一（串行）：调模型前注入提示词、排序工具、裁剪上下文并调用模型插件产出回答',
  'turn/gate:session/after-model': '关口二（串行）：模型返回回答后执行审查、脱敏、改写或安全拦停检查',
  'turn/event:session/new-message~assistant': '广播助手回复入历史通知（session/new-message: assistant），同步持久化与推流',
  'turn/gate:session/before-tool': '关口三（串行）：工具执行前执行安全审批与权限闸门校验（允许 deny 或 stop）',
  'turn/gate:session/after-tool': '关口四（串行）：工具执行完成后审查、裁剪或改写输出文本，再写入消息历史',
  'turn/event:session/new-message~toolResult': '广播工具输出入历史通知（session/new-message: toolResult），触发落库与轨迹记录',
  'turn/event:session/change~done': '广播会话收敛终态通知（session/change: done/failed/stopped），完成本轮收口与清理',
};

/** 事件监听器在缺少显式注释时的精准中文用途兜底模板。 */
function buildListenerFallbackDoc(listener: TsEventListenerRecord): string {
  const ev = listener.eventName;
  if (ev === 'http/register') {
    return `${listener.pluginName} 插件在 http/register 关口向 Fastify 服务注册专属 HTTP 路由与中间件`;
  }
  if (ev === 'ready') return `${listener.pluginName} 插件响应 ready 开工广播，初始化后台运行态与外部连接`;

  if (ev === 'session/before-model') {
    return `${listener.pluginName} 插件监听关口一（session/before-model），在模型调用前处理提示词、上下文或推理请求`;
  }
  if (ev === 'session/after-model') {
    return `${listener.pluginName} 插件监听关口二（session/after-model），在模型返回后执行结果检查与后处理`;
  }
  if (ev === 'session/before-tool') {
    return `${listener.pluginName} 插件监听关口三（session/before-tool），在工具调用前执行安全审批与拦截判定`;
  }
  if (ev === 'session/after-tool') {
    return `${listener.pluginName} 插件监听关口四（session/after-tool），在工具返回后审查或加工输出结果`;
  }
  if (ev === 'session/new-message') {
    return `${listener.pluginName} 插件旁听 session/new-message 消息广播，执行持久化、推流或观测记录`;
  }
  if (ev === 'session/change') {
    return `${listener.pluginName} 插件旁听 session/change 状态切换广播，同步会话运行态与终态收口`;
  }
  return `${listener.pluginName} 插件在 ${listener.symbol} 监听并处理 ${ev} 事件`;
}

/**
 * 向链构建器中添加单个节点，并从真实 TS/Rust AST 索引中解析精确行号、签名与文档首段。
 * @param b 链构建器上下文。
 * @param spec 节点声明规格。
 * @returns 已添加节点的 anchorId。
 */
function addManifestNode(b: ChainBuilderContext, spec: AddNodeSpec): string {
  let startLine = 0;
  let endLine = 0;
  let signature = spec.overrideSignature ?? '';
  let docSummary = '';
  let docFull = '';

  if (spec.rustLookup === true) {
    const rustItem = b.rustBySymbol.get(spec.symbol);
    if (rustItem !== undefined) {
      startLine = rustItem.startLine;
      endLine = rustItem.endLine;
      signature = rustItem.signature;
      docSummary = rustItem.docSummary;
      docFull = rustItem.docFull;
    }
    if (rustItem === undefined) {
      b.missingAnchors.push(`${spec.file}#${spec.symbol}`);
    }
  }

  if (spec.rustLookup !== true) {
    const tsSym: TsSymbolRecord | undefined = b.tsAnalysis.symbolMap.get(`${spec.file}#${spec.symbol}`);
    if (tsSym !== undefined) {
      startLine = tsSym.startLine;
      endLine = tsSym.endLine;
      signature = tsSym.signature;
      docSummary = tsSym.docSummary;
      docFull = tsSym.docFull;
    }
    if (tsSym === undefined && spec.overrideSignature === undefined) {
      b.missingAnchors.push(`${spec.file}#${spec.symbol}`);
    }
  }

  const fallbackText = spec.fallbackDoc ?? FALLBACK_DOC_BY_ANCHOR[spec.anchorId] ?? '';
  if (docSummary.trim().length === 0 && fallbackText.length > 0) {
    docSummary = fallbackText;
  }
  if (docSummary.trim().length === 0) {
    docSummary = `执行 ${spec.symbol}（位于 ${spec.file}）`;
  }
  if (docFull.trim().length === 0) {
    docFull = docSummary;
  }

  let order = b.rootIds.length;
  const parent = b.nodeMap.get(spec.parentId);
  if (parent !== undefined) {
    order = parent.childIds.length;
    parent.childIds.push(spec.anchorId);
  }
  if (parent === undefined && spec.parentId.length === 0) {
    b.rootIds.push(spec.anchorId);
  }

  const draft: DraftNode = {
    id: spec.anchorId,
    anchorId: spec.anchorId,
    parentId: spec.parentId,
    childIds: [],
    depth: 0,
    order,
    execKind: spec.execKind,
    dispatchMode: spec.dispatchMode,
    parallelGroupId: spec.parallelGroupId ?? '',
    eventName: spec.eventName ?? '',
    gateOrder: spec.gateOrder,
    file: spec.file,
    startLine,
    endLine,
    symbol: spec.symbol,
    signature,
    docSummary,
    docFull,
    repeat: spec.repeat ?? null,
  };
  b.nodeMap.set(spec.anchorId, draft);
  return spec.anchorId;
}

/**
 * 为指定事件容器节点自动追加 AST 发现的全部插件监听器子节点。
 * @param b 链构建器上下文。
 * @param containerId 事件容器节点 ID。
 * @param eventName Cordis 事件名。
 * @param isParallelOrEvent 是否共享 `parallelGroupId`。
 */
function appendEventListeners(
  b: ChainBuilderContext,
  containerId: string,
  eventName: string,
  isParallelOrEvent: boolean,
): void {
  const listeners: readonly TsEventListenerRecord[] = b.tsAnalysis.listenersByEvent.get(eventName) ?? [];
  let groupId = '';
  if (isParallelOrEvent) {
    groupId = `event:${eventName}`;
  }
  const seenCounts = new Map<string, number>();

  for (const listener of listeners) {
    //M 跳过仅用于纯测试辅助插件 mock-echo 的静态监听，保持生产架构图纯净。
    if (listener.pluginName === 'mock-echo') {
      continue;
    }
    const baseKey = `${containerId}/${listener.pluginName}/${listener.symbol}`;
    const dupIdx = seenCounts.get(baseKey) ?? 0;
    seenCounts.set(baseKey, dupIdx + 1);
    let anchorId = baseKey;
    if (dupIdx > 0) {
      anchorId = `${baseKey}~${String(dupIdx)}`;
    }

    const parent = b.nodeMap.get(containerId);
    if (parent === undefined) {
      continue;
    }
    const order = parent.childIds.length;
    parent.childIds.push(anchorId);

    const fallbackDoc = buildListenerFallbackDoc(listener);
    let resolvedSummary = fallbackDoc;
    if (listener.docSummary.trim().length > 0) {
      resolvedSummary = listener.docSummary.trim();
    }
    let resolvedFull = resolvedSummary;
    if (listener.docFull.trim().length > 0) {
      resolvedFull = listener.docFull.trim();
    }

    b.nodeMap.set(anchorId, {
      id: anchorId,
      anchorId,
      parentId: containerId,
      childIds: [],
      depth: 0,
      order,
      execKind: 'seq',
      dispatchMode: 'call',
      parallelGroupId: groupId,
      eventName,
      file: listener.file,
      startLine: listener.startLine,
      endLine: listener.endLine,
      symbol: listener.symbol,
      signature: listener.signature,
      docSummary: resolvedSummary,
      docFull: resolvedFull,
      repeat: null,
    });
  }
}

/**
 * 将构建器内的节点图按 DFS 先序重算 depth 并冻结为标准 `StackDocChain`。
 * @param b 链构建器上下文。
 * @returns 静态 AST 调用链对象。
 */
function finalizeChain(b: ChainBuilderContext): StackDocChain {
  const orderedNodes: StackDocNode[] = [];
  const visited = new Set<string>();

  const dfs = (nodeId: string, depth: number): void => {
    if (visited.has(nodeId)) return;

    const draft = b.nodeMap.get(nodeId);
    if (draft === undefined) return;

    visited.add(nodeId);
    draft.depth = depth;
    orderedNodes.push({
      id: draft.id,
      anchorId: draft.anchorId,
      instancePath: '',
      parentId: draft.parentId,
      childIds: [...draft.childIds],
      depth: draft.depth,
      order: draft.order,
      execKind: draft.execKind,
      dispatchMode: draft.dispatchMode,
      parallelGroupId: draft.parallelGroupId,
      eventName: draft.eventName,
      gateOrder: draft.gateOrder,
      file: draft.file,
      startLine: draft.startLine,
      endLine: draft.endLine,
      symbol: draft.symbol,
      signature: draft.signature,
      docSummary: draft.docSummary,
      docFull: draft.docFull,
      repeat: draft.repeat,
      evidenceSource: 'static_ast',
      paramsBefore: null,
      paramsAfter: null,
      paramDiff: [],
      diffSummary: paramDiff.createEmptyDiffSummary(),
      runtimeEvidence: null,
      unanchored: false,
    });
    for (const childId of draft.childIds) {
      dfs(childId, depth + 1);
    }
  };

  for (const rootId of b.rootIds) {
    dfs(rootId, 0);
  }

  return {
    chainId: b.chainId,
    rootIds: [...b.rootIds],
    nodes: orderedNodes,
    runtimeSpanCount: 0,
    sessionId: '',
  };
}

/**
 * 构建 Chain A：`boot` 启动链（Rust 壳 → Main → 四件套骨架 → 拓扑插件 → http/register → ready → 关停）。
 * @param tsAnalysis TS AST 分析结果。
 * @param rustBySymbol Rust 符号表。
 * @param missingAnchors 缺失锚点输出数组。
 * @returns `boot` 静态调用链。
 */
function buildBootChain(
  tsAnalysis: TsProjectAnalysis,
  rustBySymbol: ReadonlyMap<string, RustFunctionItem>,
  missingAnchors: string[],
): StackDocChain {
  const b: ChainBuilderContext = {
    chainId: 'boot',
    tsAnalysis,
    rustBySymbol,
    nodeMap: new Map(),
    rootIds: [],
    missingAnchors,
  };

  //M 1. Rust Tauri 壳层监督与进程拉起链
  addManifestNode(b, {
    anchorId: 'boot/supervisor.rs#parse_cli_args',
    parentId: '',
    execKind: 'external_shell',
    dispatchMode: 'call',
    file: RUST_SUPERVISOR_REL_PATH,
    symbol: 'parse_cli_args',
    rustLookup: true,
  });

  const watchLoopId = addManifestNode(b, {
    anchorId: 'boot/supervisor.rs#BackendSupervisor::watch_loop',
    parentId: '',
    execKind: 'external_shell',
    dispatchMode: 'call',
    file: RUST_SUPERVISOR_REL_PATH,
    symbol: 'BackendSupervisor::watch_loop',
    rustLookup: true,
  });

  addManifestNode(b, {
    anchorId: 'boot/supervisor.rs#BackendSupervisor::build_trial_command',
    parentId: watchLoopId,
    execKind: 'external_shell',
    dispatchMode: 'spawn',
    file: RUST_SUPERVISOR_REL_PATH,
    symbol: 'BackendSupervisor::build_trial_command',
    rustLookup: true,
  });

  const spawnId = addManifestNode(b, {
    anchorId: 'boot/supervisor.rs#BackendSupervisor::spawn_backend',
    parentId: watchLoopId,
    execKind: 'external_shell',
    dispatchMode: 'spawn',
    file: RUST_SUPERVISOR_REL_PATH,
    symbol: 'BackendSupervisor::spawn_backend',
    rustLookup: true,
  });

  //M 2. TypeScript 后端进程主入口 `src/Main.ts`
  const mainEntryId = addManifestNode(b, {
    anchorId: 'boot/src/Main.ts#isMainEntry',
    parentId: spawnId,
    execKind: 'entry',
    dispatchMode: 'call',
    file: 'src/Main.ts',
    symbol: 'isMainEntry',
  });

  const runMainId = addManifestNode(b, {
    anchorId: 'boot/src/Main.ts#runMain',
    parentId: mainEntryId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Main.ts',
    symbol: 'runMain',
  });

  addManifestNode(b, {
    anchorId: 'boot/src/utils/Checks.ts#parseServeArgs',
    parentId: runMainId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/utils/Checks.ts',
    symbol: 'parseServeArgs',
  });

  addManifestNode(b, {
    anchorId: 'boot/src/utils/Checks.ts#checkServeOptions',
    parentId: runMainId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/utils/Checks.ts',
    symbol: 'checkServeOptions',
  });

  const createAppId = addManifestNode(b, {
    anchorId: 'boot/src/Main.ts#createApp',
    parentId: runMainId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Main.ts',
    symbol: 'createApp',
  });

  //M Step 1：三大基础骨架服务固定顺序挂载
  addManifestNode(b, {
    anchorId: 'boot/src/Resources.ts#Resources.constructor',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'plugin',
    file: 'src/Resources.ts',
    symbol: 'Resources.constructor',
  });
  addManifestNode(b, {
    anchorId: 'boot/src/Tools.ts#Tools.constructor',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'plugin',
    file: 'src/Tools.ts',
    symbol: 'Tools.constructor',
  });
  addManifestNode(b, {
    anchorId: 'boot/src/Sessions.ts#Sessions.constructor',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'plugin',
    file: 'src/Sessions.ts',
    symbol: 'Sessions.constructor',
  });

  //M Step 2：拓扑依赖排序与内置插件挂载循环
  addManifestNode(b, {
    anchorId: 'boot/src/plugins/Index.ts#sortPluginsByDependencies',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/Index.ts',
    symbol: 'sortPluginsByDependencies',
  });

  const mainCreateAppSym = tsAnalysis.symbolMap.get('src/Main.ts#createApp');
  const pluginLoopSig =
    `for (const pluginName of orderedPluginNames) await ctx.plugin(...) `
    + `[${String(tsAnalysis.topologicalPlugins.length)}]`;
  addManifestNode(b, {
    anchorId: 'boot/src/Main.ts#plugin-mount-loop',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'plugin',
    file: 'src/Main.ts',
    symbol: 'plugin-mount-loop',
    overrideSignature: pluginLoopSig,
    repeat: {
      kind: 'dynamic_list',
      counterKey: 'plugin',
      staticInstances: tsAnalysis.topologicalPlugins,
      maxHint: '',
    },
  });
  const pluginLoopDraft = b.nodeMap.get('boot/src/Main.ts#plugin-mount-loop');
  if (pluginLoopDraft !== undefined && mainCreateAppSym !== undefined) {
    b.nodeMap.set('boot/src/Main.ts#plugin-mount-loop', {
      ...pluginLoopDraft,
      startLine: mainCreateAppSym.startLine,
      endLine: mainCreateAppSym.endLine,
    });
  }

  //M Step 3：Fastify 5 HTTP 服务与 http/register 串行关口
  addManifestNode(b, {
    anchorId: 'boot/src/utils/Checks.ts#resolveServeStartupOptions',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/utils/Checks.ts',
    symbol: 'resolveServeStartupOptions',
  });
  addManifestNode(b, {
    anchorId: 'boot/src/Server.ts#JimuHttpServer.constructor',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Server.ts',
    symbol: 'JimuHttpServer.constructor',
  });

  const httpRegisterId = addManifestNode(b, {
    anchorId: 'boot/gate:http/register',
    parentId: createAppId,
    execKind: 'gate',
    dispatchMode: 'serial',
    eventName: 'http/register',
    file: 'src/Main.ts',
    symbol: 'ctx.serial("http/register")',
    overrideSignature: "ctx.serial('http/register', httpServer): Promise<void>",
  });
  if (mainCreateAppSym !== undefined) {
    const regNode = b.nodeMap.get(httpRegisterId);
    if (regNode !== undefined) {
      b.nodeMap.set(httpRegisterId, {
        ...regNode,
        startLine: mainCreateAppSym.startLine,
        endLine: mainCreateAppSym.endLine,
      });
    }
  }
  appendEventListeners(b, httpRegisterId, 'http/register', false);

  addManifestNode(b, {
    anchorId: 'boot/src/Server.ts#JimuHttpServer.start',
    parentId: createAppId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Server.ts',
    symbol: 'JimuHttpServer.start',
  });

  //M Step 4：ready 广播开工通知
  const readyId = addManifestNode(b, {
    anchorId: 'boot/event:ready',
    parentId: createAppId,
    execKind: 'event',
    dispatchMode: 'emit',
    eventName: 'ready',
    parallelGroupId: 'event:ready',
    file: 'src/Main.ts',
    symbol: 'ctx.emit("ready")',
    overrideSignature: "ctx.emit('ready', argv): void",
  });
  if (mainCreateAppSym !== undefined) {
    const readyNode = b.nodeMap.get(readyId);
    if (readyNode !== undefined) {
      b.nodeMap.set(readyId, {
        ...readyNode,
        startLine: mainCreateAppSym.startLine,
        endLine: mainCreateAppSym.endLine,
      });
    }
  }
  appendEventListeners(b, readyId, 'ready', true);

  //M 关停信号注册与优雅退出
  addManifestNode(b, {
    anchorId: 'boot/src/Server.ts#JimuHttpServer.setShutdownHandler',
    parentId: runMainId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Server.ts',
    symbol: 'JimuHttpServer.setShutdownHandler',
  });
  addManifestNode(b, {
    anchorId: 'boot/src/utils/SessionHelpers.ts#waitForShutdown',
    parentId: runMainId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/utils/SessionHelpers.ts',
    symbol: 'waitForShutdown',
  });
  addManifestNode(b, {
    anchorId: 'boot/src/Server.ts#JimuHttpServer.close',
    parentId: runMainId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Server.ts',
    symbol: 'JimuHttpServer.close',
  });

  return finalizeChain(b);
}

/**
 * 构建 Chain B：`turn` 一轮对话链（入站 → Session.send → Session.run → 四关口循环 → 工具执行 → 回复）。
 * @param tsAnalysis TS AST 分析结果。
 * @param rustBySymbol Rust 符号表。
 * @param missingAnchors 缺失锚点输出数组。
 * @returns `turn` 静态调用链。
 */
function buildTurnChain(
  tsAnalysis: TsProjectAnalysis,
  rustBySymbol: ReadonlyMap<string, RustFunctionItem>,
  missingAnchors: string[],
): StackDocChain {
  const b: ChainBuilderContext = {
    chainId: 'turn',
    tsAnalysis,
    rustBySymbol,
    nodeMap: new Map(),
    rootIds: [],
    missingAnchors,
  };

  //M 1. 入口层：web-api 与 feishu 双入站渠道
  const inboundId = addManifestNode(b, {
    anchorId: 'turn/src/plugins/web-api/index.ts#WebApiService',
    parentId: '',
    execKind: 'entry',
    dispatchMode: 'call',
    file: 'src/plugins/web-api/index.ts',
    symbol: 'WebApiService',
  });

  const feishuSvcId = addManifestNode(b, {
    anchorId: 'turn/src/plugins/feishu/index.ts#FeishuService',
    parentId: inboundId,
    execKind: 'entry',
    dispatchMode: 'call',
    file: 'src/plugins/feishu/index.ts',
    symbol: 'FeishuService',
  });

  const feishuInboundId = addManifestNode(b, {
    anchorId: 'turn/src/plugins/feishu/index.ts#FeishuService.handleInboundEvent',
    parentId: feishuSvcId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/feishu/index.ts',
    symbol: 'FeishuService.handleInboundEvent',
  });

  addManifestNode(b, {
    anchorId: 'turn/src/plugins/feishu/index.ts#FeishuService.processChatMessageLocked',
    parentId: feishuInboundId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/feishu/index.ts',
    symbol: 'FeishuService.processChatMessageLocked',
  });

  addManifestNode(b, {
    anchorId: 'turn/src/plugins/collab/Relay.ts#RelayService.enqueueInbound',
    parentId: inboundId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/collab/Relay.ts',
    symbol: 'RelayService.enqueueInbound',
  });

  addManifestNode(b, {
    anchorId: 'turn/src/plugins/collab/Relay.ts#RelayService.replyMessage',
    parentId: inboundId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/collab/Relay.ts',
    symbol: 'RelayService.replyMessage',
  });

  const botsId = addManifestNode(b, {
    anchorId: 'turn/src/plugins/agent-core/Bots.ts#BotsService',
    parentId: inboundId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/agent-core/Bots.ts',
    symbol: 'BotsService',
  });

  const botsReceiveId = addManifestNode(b, {
    anchorId: 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
    parentId: botsId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/plugins/agent-core/Bots.ts',
    symbol: 'BotsService.receiveMessage',
  });

  //M 2. 用户消息入历史并广播 session/new-message
  const sendId = addManifestNode(b, {
    anchorId: 'turn/src/Sessions.ts#Session.send',
    parentId: botsReceiveId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Sessions.ts',
    symbol: 'Session.send',
  });

  const appendUserId = addManifestNode(b, {
    anchorId: 'turn/src/Sessions.ts#Session.append~user',
    parentId: sendId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Sessions.ts',
    symbol: 'Session.append',
  });

  const sessionAppendSym = tsAnalysis.symbolMap.get('src/Sessions.ts#Session.append');
  const sessionChangeSym = tsAnalysis.symbolMap.get('src/Sessions.ts#Session.transition');
  const sessionStepSym = tsAnalysis.symbolMap.get('src/Sessions.ts#Session.runOneStep');
  const sessionToolSym = tsAnalysis.symbolMap.get('src/Sessions.ts#Session.executeToolCalls');
  const toolsExecSym = tsAnalysis.symbolMap.get('src/Tools.ts#Tools.execute');

  const userMsgEventId = addManifestNode(b, {
    anchorId: 'turn/event:session/new-message~user',
    parentId: appendUserId,
    execKind: 'event',
    dispatchMode: 'emit',
    eventName: 'session/new-message',
    parallelGroupId: 'event:session/new-message',
    file: 'src/Sessions.ts',
    symbol: 'ctx.emit("session/new-message")',
    overrideSignature: "ctx.emit('session/new-message', session, userMessage): void",
  });
  if (sessionAppendSym !== undefined) {
    const n = b.nodeMap.get(userMsgEventId);
    if (n !== undefined) {
      b.nodeMap.set(userMsgEventId, { ...n, startLine: sessionAppendSym.startLine, endLine: sessionAppendSym.endLine });
    }
  }
  appendEventListeners(b, userMsgEventId, 'session/new-message', true);

  //M 3. Session.run 主循环
  const runId = addManifestNode(b, {
    anchorId: 'turn/src/Sessions.ts#Session.run',
    parentId: botsReceiveId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Sessions.ts',
    symbol: 'Session.run',
  });

  const changeRunningId = addManifestNode(b, {
    anchorId: 'turn/event:session/change~running',
    parentId: runId,
    execKind: 'event',
    dispatchMode: 'emit',
    eventName: 'session/change',
    parallelGroupId: 'event:session/change',
    file: 'src/Sessions.ts',
    symbol: 'ctx.emit("session/change", running)',
    overrideSignature: "ctx.emit('session/change', session, prevState): void",
  });
  if (sessionChangeSym !== undefined) {
    const n = b.nodeMap.get(changeRunningId);
    if (n !== undefined) {
      b.nodeMap.set(changeRunningId, {
        ...n,
        startLine: sessionChangeSym.startLine,
        endLine: sessionChangeSym.endLine,
      });
    }
  }
  appendEventListeners(b, changeRunningId, 'session/change', true);

  //M 4. 单步模型推理循环（runOneStep repeat=loop(step)）
  const stepId = addManifestNode(b, {
    anchorId: 'turn/src/Sessions.ts#Session.runOneStep',
    parentId: runId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Sessions.ts',
    symbol: 'Session.runOneStep',
    repeat: {
      kind: 'loop',
      counterKey: 'step',
      staticInstances: [],
      maxHint: 'MAX_LOOP_STEPS',
    },
  });

  //M 关口 1：session/before-model
  const gate1Id = addManifestNode(b, {
    anchorId: 'turn/gate:session/before-model',
    parentId: stepId,
    execKind: 'gate',
    dispatchMode: 'serial',
    eventName: 'session/before-model',
    gateOrder: 1,
    file: 'src/Sessions.ts',
    symbol: 'ctx.serial("session/before-model")',
    overrideSignature: "ctx.serial('session/before-model', chatRequest): Promise<void>",
  });
  if (sessionStepSym !== undefined) {
    const n = b.nodeMap.get(gate1Id);
    if (n !== undefined) {
      b.nodeMap.set(gate1Id, { ...n, startLine: sessionStepSym.startLine, endLine: sessionStepSym.endLine });
    }
  }
  appendEventListeners(b, gate1Id, 'session/before-model', false);

  //M 关口 2：session/after-model
  const gate2Id = addManifestNode(b, {
    anchorId: 'turn/gate:session/after-model',
    parentId: stepId,
    execKind: 'gate',
    dispatchMode: 'serial',
    eventName: 'session/after-model',
    gateOrder: 2,
    file: 'src/Sessions.ts',
    symbol: 'ctx.serial("session/after-model")',
    overrideSignature: "ctx.serial('session/after-model', answeredRequest): Promise<void>",
  });
  if (sessionStepSym !== undefined) {
    const n = b.nodeMap.get(gate2Id);
    if (n !== undefined) {
      b.nodeMap.set(gate2Id, { ...n, startLine: sessionStepSym.startLine, endLine: sessionStepSym.endLine });
    }
  }
  appendEventListeners(b, gate2Id, 'session/after-model', false);

  //M 广播 assistant 回复消息
  const asstMsgEventId = addManifestNode(b, {
    anchorId: 'turn/event:session/new-message~assistant',
    parentId: stepId,
    execKind: 'event',
    dispatchMode: 'emit',
    eventName: 'session/new-message',
    parallelGroupId: 'event:session/new-message',
    file: 'src/Sessions.ts',
    symbol: 'ctx.emit("session/new-message", assistant)',
    overrideSignature: "ctx.emit('session/new-message', session, assistantMessage): void",
  });
  if (sessionAppendSym !== undefined) {
    const n = b.nodeMap.get(asstMsgEventId);
    if (n !== undefined) {
      b.nodeMap.set(asstMsgEventId, {
        ...n,
        startLine: sessionAppendSym.startLine,
        endLine: sessionAppendSym.endLine,
      });
    }
  }
  appendEventListeners(b, asstMsgEventId, 'session/new-message', true);

  //M 5. 单步工具调用循环（executeToolCalls repeat=loop(tool)）
  const execToolsId = addManifestNode(b, {
    anchorId: 'turn/src/Sessions.ts#Session.executeToolCalls',
    parentId: stepId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Sessions.ts',
    symbol: 'Session.executeToolCalls',
    repeat: {
      kind: 'loop',
      counterKey: 'tool',
      staticInstances: [],
      maxHint: '',
    },
  });

  const toolsExecuteId = addManifestNode(b, {
    anchorId: 'turn/src/Tools.ts#Tools.execute',
    parentId: execToolsId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/Tools.ts',
    symbol: 'Tools.execute',
  });

  //M 关口 3：session/before-tool
  const gate3Id = addManifestNode(b, {
    anchorId: 'turn/gate:session/before-tool',
    parentId: toolsExecuteId,
    execKind: 'gate',
    dispatchMode: 'serial',
    eventName: 'session/before-tool',
    gateOrder: 3,
    file: 'src/Tools.ts',
    symbol: 'ctx.serial("session/before-tool")',
    overrideSignature: "ctx.serial('session/before-tool', toolGate): Promise<void>",
  });
  if (toolsExecSym !== undefined) {
    const n = b.nodeMap.get(gate3Id);
    if (n !== undefined) {
      b.nodeMap.set(gate3Id, { ...n, startLine: toolsExecSym.startLine, endLine: toolsExecSym.endLine });
    }
  }
  appendEventListeners(b, gate3Id, 'session/before-tool', false);

  addManifestNode(b, {
    anchorId: 'turn/src/utils/SessionHelpers.ts#runToolSafely',
    parentId: toolsExecuteId,
    execKind: 'seq',
    dispatchMode: 'call',
    file: 'src/utils/SessionHelpers.ts',
    symbol: 'runToolSafely',
  });

  //M 关口 4：session/after-tool
  const gate4Id = addManifestNode(b, {
    anchorId: 'turn/gate:session/after-tool',
    parentId: execToolsId,
    execKind: 'gate',
    dispatchMode: 'serial',
    eventName: 'session/after-tool',
    gateOrder: 4,
    file: 'src/Sessions.ts',
    symbol: 'ctx.serial("session/after-tool")',
    overrideSignature: "ctx.serial('session/after-tool', toolDone): Promise<void>",
  });
  if (sessionToolSym !== undefined) {
    const n = b.nodeMap.get(gate4Id);
    if (n !== undefined) {
      b.nodeMap.set(gate4Id, { ...n, startLine: sessionToolSym.startLine, endLine: sessionToolSym.endLine });
    }
  }
  appendEventListeners(b, gate4Id, 'session/after-tool', false);

  const toolMsgEventId = addManifestNode(b, {
    anchorId: 'turn/event:session/new-message~toolResult',
    parentId: execToolsId,
    execKind: 'event',
    dispatchMode: 'emit',
    eventName: 'session/new-message',
    parallelGroupId: 'event:session/new-message',
    file: 'src/Sessions.ts',
    symbol: 'ctx.emit("session/new-message", toolResult)',
    overrideSignature: "ctx.emit('session/new-message', session, toolResultMessage): void",
  });
  if (sessionAppendSym !== undefined) {
    const n = b.nodeMap.get(toolMsgEventId);
    if (n !== undefined) {
      b.nodeMap.set(toolMsgEventId, { ...n, startLine: sessionAppendSym.startLine, endLine: sessionAppendSym.endLine });
    }
  }
  appendEventListeners(b, toolMsgEventId, 'session/new-message', true);

  //M 6. 收敛终态广播 session/change (done | failed | stopped)
  const changeDoneId = addManifestNode(b, {
    anchorId: 'turn/event:session/change~done',
    parentId: runId,
    execKind: 'event',
    dispatchMode: 'emit',
    eventName: 'session/change',
    parallelGroupId: 'event:session/change',
    file: 'src/Sessions.ts',
    symbol: 'ctx.emit("session/change", done|failed|stopped)',
    overrideSignature: "ctx.emit('session/change', session, prevState): void",
  });
  if (sessionChangeSym !== undefined) {
    const n = b.nodeMap.get(changeDoneId);
    if (n !== undefined) {
      b.nodeMap.set(changeDoneId, { ...n, startLine: sessionChangeSym.startLine, endLine: sessionChangeSym.endLine });
    }
  }
  appendEventListeners(b, changeDoneId, 'session/change', true);

  return finalizeChain(b);
}

/** 构造两条静态调用链的结果。 */
export interface BuildManifestChainsResult {
  readonly chains: readonly StackDocChain[];    /** [boot, turn] 两条完整调用链 */
  readonly missingAnchors: readonly string[];   /** 未能从源码解析到的清单符号列表 */
  readonly anchorKeySet: ReadonlySet<string>;   /** 所有合法静态锚点与事件锚点集合 */
}

/**
 * 基于真实 TS 与 Rust AST 扫描结果，构建 `boot` 与 `turn` 双链及合法静态锚点集合。
 * @param tsAnalysis TS 编译器分析快照。
 * @param rustItems Rust 监督器函数扫描结果。
 * @returns 双链结构、缺失锚点清单与全量合法锚点集合。
 */
export function buildManifestChains(
  tsAnalysis: TsProjectAnalysis,
  rustItems: readonly RustFunctionItem[],
): BuildManifestChainsResult {
  const rustBySymbol = new Map<string, RustFunctionItem>();
  for (const item of rustItems) {
    rustBySymbol.set(item.symbol, item);
    if (!rustBySymbol.has(item.name)) {
      rustBySymbol.set(item.name, item);
    }
  }

  const missingAnchors: string[] = [];
  const bootChain = buildBootChain(tsAnalysis, rustBySymbol, missingAnchors);
  const turnChain = buildTurnChain(tsAnalysis, rustBySymbol, missingAnchors);
  const chains: readonly StackDocChain[] = [bootChain, turnChain];

  const anchorKeySet = new Set<string>();
  for (const chain of chains) {
    for (const node of chain.nodes) {
      anchorKeySet.add(node.anchorId);
      if (node.eventName.length > 0) {
        if (node.execKind === 'gate') {
          anchorKeySet.add(`gate:${node.eventName}`);
        }
        if (node.execKind === 'event') {
          anchorKeySet.add(`event:${node.eventName}`);
        }
        anchorKeySet.add(node.eventName);
      }
      if (node.symbol.length > 0) {
        anchorKeySet.add(node.symbol);
      }
    }
  }
  for (const fnEntry of tsAnalysis.functionIndex) {
    anchorKeySet.add(`${fnEntry.file}#${fnEntry.symbol}`);
  }

  return { chains, missingAnchors, anchorKeySet };
}
