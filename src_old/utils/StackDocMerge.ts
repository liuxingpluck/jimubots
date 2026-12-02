/**
 * JimuBots #266 静态 AST 调用树与真实运行时跨度确定性合流引擎（src/utils/StackDocMerge.ts）：
 * 1. 纯函数、零 Node 专属依赖，供服务端 API 与浏览器端导入 JSON 场景共同复用；
 * 2. 相同输入无论运行时跨度顺序如何打乱，必然产生完全一致的输出（严格确定性）；
 * 3. 支持多步推理循环（`step#N`）、单步多工具循环（`tool#M`）、动态插件挂载列表（`not_observed` / `unanchored`）及孤儿跨度挂载。
 */
import type {
  ParamDiffEntry,
  ParamDiffSummary,
  RedactedJson,
  RuntimeSpanEvidence,
  StackDocChain,
  StackDocEvidenceSource,
  StackDocNode,
  StackDocNodeParams,
} from '../types/StackDoc.ts';
import * as paramDiff from './ParamDiff.ts';

/** `mergeStackDocChain` 单对象入参（遵循 `#783`）。 */
export interface MergeStackDocChainInput {
  readonly staticChain: StackDocChain;                       /** 构建期静态 AST 调用链模板 */
  readonly spans: readonly RuntimeSpanEvidence[];            /** 运行时采集到的跨度证据数组 */
  readonly nodeParams: readonly StackDocNodeParams[];        /** 按 spanId 索引的脱敏前后参数快照 */
  readonly pluginOrder?: readonly string[];                  /** 运行时实际插件挂载顺序（boot 链用） */
  readonly bootArgv?: readonly string[];                     /** 运行时脱敏 CLI argv（佐证 spawn_backend） */
  readonly sessionId?: string;                               /** 本次合流选中的会话 ID（turn 链用） */
  readonly turnId?: string;                                  /** 可选单轮用户消息 ID（严格过滤单轮全链路跨度） */
  readonly revealSecrets?: boolean;                          /** 仅允许本机回环管理员显式置 true 保留明文对比 */
  readonly maxSteps?: number;                                /** 可选最大展开步数上限 */
}

/** 内部构建中的可变节点结构。 */
interface WorkingNode {
  id: string;                                     /** 节点实例 ID */
  anchorId: string;                               /** 静态锚点 ID */
  instancePath: string;                           /** 实例路径后缀 */
  parentId: string;                               /** 父实例 ID */
  childIds: string[];                             /** 有序子节点 ID 列表 */
  depth: number;                                  /** 节点深度 */
  order: number;                                  /** 同级排序序号 */
  execKind: StackDocNode['execKind'];             /** 执行语义 */
  dispatchMode: StackDocNode['dispatchMode'];     /** Cordis 派发模式 */
  parallelGroupId: string;                        /** 并行分组 ID */
  eventName: string;                              /** 事件名 */
  gateOrder?: number;                             /** 四关口序号 */
  file: string;                                   /** 相对文件路径 */
  startLine: number;                              /** 起始行号 */
  endLine: number;                                /** 结束行号 */
  symbol: string;                                 /** 符号名 */
  signature: string;                              /** 签名 */
  docSummary: string;                             /** 文档首段 */
  docFull?: string;                               /** 完整文档说明 */
  repeat: StackDocNode['repeat'];                 /** 循环或动态列表描述 */
  evidenceSource: StackDocEvidenceSource;         /** 证据来源 */
  paramsBefore: RedactedJson;                     /** 进入前快照 */
  paramsAfter: RedactedJson;                      /** 离开后快照 */
  paramDiff: readonly ParamDiffEntry[];           /** 参数差异 */
  diffSummary: ParamDiffSummary;                  /** 差异计数摘要 */
  runtimeEvidence: RuntimeSpanEvidence | null;    /** 运行时跨度 */
  unanchored: boolean;                            /** 是否无静态锚点 */
}

/**
 * 对运行时跨度列表执行确定性排序（先 `seq`，再 `startedAtMs`，最后 `spanId` 字典序）。
 * @param spans 原始运行时跨度列表。
 * @returns 排序后的新数组。
 */
function sortSpansDeterministically(spans: readonly RuntimeSpanEvidence[]): RuntimeSpanEvidence[] {
  return [...spans].sort((a, b) => {
    const aHasSeq = a.seq >= 0;
    const bHasSeq = b.seq >= 0;
    if (aHasSeq && bHasSeq && a.seq !== b.seq) return a.seq - b.seq;
    if (a.startedAtMs !== b.startedAtMs) return a.startedAtMs - b.startedAtMs;

    return a.spanId.localeCompare(b.spanId);
  });
}

/**
 * 计算静态模板节点可用的匹配键集合（兼容 `anchorId`、`gate:<event>`、`event:<event>` 与 `symbol`）。
 * @param node 静态模板节点。
 * @returns 可匹配该节点的锚点键数组。
 */
function getTemplateMatchKeys(node: StackDocNode): string[] {
  const keys: string[] = [node.anchorId];
  if (node.eventName.length > 0) {
    if (node.execKind === 'gate') {
      keys.push(`gate:${node.eventName}`);
    }
    if (node.execKind === 'event') {
      keys.push(`event:${node.eventName}`);
    }
    keys.push(node.eventName);
  }
  if (node.symbol.length > 0) {
    keys.push(node.symbol);
  }
  return keys;
}

/**
 * 从已排序的运行时跨度中提取目标会话的有序步序号列表。
 * @param spans 已排序运行时跨度。
 * @param maxSteps 可选最大步数限制。
 * @returns 升序去重的 stepIndex 数组。
 */
function collectObservedStepIndices(spans: readonly RuntimeSpanEvidence[], maxSteps?: number): number[] {
  const stepSet = new Set<number>();
  for (const span of spans) {
    if (span.stepIndex >= 0) {
      stepSet.add(span.stepIndex);
    }
  }
  const sorted = [...stepSet].sort((a, b) => a - b);
  if (maxSteps !== undefined && Number.isFinite(maxSteps) && maxSteps >= 1) {
    return sorted.slice(0, Math.floor(maxSteps));
  }
  return sorted;
}

/**
 * 从运行时跨度中提取指定步骤内观测到的工具调用序号列表。
 * @param spans 已排序运行时跨度。
 * @param stepIndex 目标推理步序号。
 * @returns 升序去重的 toolIndex 数组。
 */
function collectObservedToolIndices(spans: readonly RuntimeSpanEvidence[], stepIndex: number): number[] {
  const toolSet = new Set<number>();
  for (const span of spans) {
    if (span.stepIndex === stepIndex && span.toolIndex !== undefined && span.toolIndex >= 0) {
      toolSet.add(span.toolIndex);
    }
  }
  return [...toolSet].sort((a, b) => a - b);
}

/**
 * 拼接父路径与当前实例段得到标准 `instancePath`。
 * @param parentPath 父实例路径。
 * @param segment 当前实例段（如 `step#1`）。
 * @returns 组合后的路径字符串。
 */
function joinInstancePath(parentPath: string, segment: string): string {
  if (parentPath.length === 0) return segment;

  return `${parentPath}/${segment}`;
}

/**
 * 由模板节点与实例路径构造唯一实例 ID。
 * @param anchorId 静态锚点 ID。
 * @param instancePath 实例路径（模板为空串）。
 * @returns 实例 ID。
 */
function buildInstanceId(anchorId: string, instancePath: string): string {
  if (instancePath.length === 0) return anchorId;

  return `${anchorId}@${instancePath}`;
}

/**
 * 将静态模板节点克隆为可变工作节点。
 * @param template 静态模板节点。
 * @param parentId 父实例 ID。
 * @param instancePath 实例路径。
 * @param order 同级排序序号。
 * @returns 初始化的工作节点。
 */
function cloneTemplateAsWorkingNode(
  template: StackDocNode,
  parentId: string,
  instancePath: string,
  order: number,
): WorkingNode {
  return {
    id: buildInstanceId(template.anchorId, instancePath),
    anchorId: template.anchorId,
    instancePath,
    parentId,
    childIds: [],
    depth: template.depth,
    order,
    execKind: template.execKind,
    dispatchMode: template.dispatchMode,
    parallelGroupId: template.parallelGroupId,
    eventName: template.eventName,
    gateOrder: template.gateOrder,
    file: template.file,
    startLine: template.startLine,
    endLine: template.endLine,
    symbol: template.symbol,
    signature: template.signature,
    docSummary: template.docSummary,
    ...(template.docFull !== undefined && { docFull: template.docFull }),
    repeat: template.repeat,
    evidenceSource: template.evidenceSource,
    paramsBefore: template.paramsBefore,
    paramsAfter: template.paramsAfter,
    paramDiff: [...template.paramDiff],
    diffSummary: { ...template.diffSummary },
    runtimeEvidence: template.runtimeEvidence,
    unanchored: template.unanchored,
  };
}

/**
 * 为已绑定的工作节点应用真实运行时跨度及前后参数脱敏差异。
 * @param node 目标工作节点。
 * @param span 匹配的运行时跨度。
 * @param paramsBySpanId 按 spanId 索引的参数快照表。
 */
function bindEvidenceToNode(
  node: WorkingNode,
  span: RuntimeSpanEvidence,
  paramsBySpanId: ReadonlyMap<string, StackDocNodeParams>,
  revealSecrets: boolean,
): void {
  node.runtimeEvidence = span;
  if (node.evidenceSource === 'static_ast') {
    node.evidenceSource = 'hybrid_merged';
  }
  const pair = paramsBySpanId.get(span.spanId);
  if (pair !== undefined) {
    let limits = paramDiff.STACK_DOC_FULL_LIMITS;
    if (revealSecrets) {
      limits = { ...paramDiff.STACK_DOC_FULL_LIMITS, revealSecrets: true };
    }
    const diffRes = paramDiff.computeParamDiff({
      before: pair.paramsBefore,
      after: pair.paramsAfter,
      alreadyRedacted: true,
      limits,
    });
    node.paramsBefore = diffRes.before;
    node.paramsAfter = diffRes.after;
    node.paramDiff = diffRes.entries;
    node.diffSummary = diffRes.summary;
  }
}

/**
 * 在候选跨度中按锚点键、步骤号、工具号和动态实例名查找首个未消费跨度。
 * @param template 静态模板节点。
 * @param spans 已排序的运行时跨度列表。
 * @param consumedSpanIds 已绑定跨度集合。
 * @param stepIndex 当前上下文步序号（无则 -1）。
 * @param toolIndex 当前上下文工具序号（无则 -1）。
 * @param dynamicInstanceName 动态列表实例名（如插件名）。
 * @returns 匹配的跨度；未命中返回 undefined。
 */
function findMatchingSpan(
  template: StackDocNode,
  spans: readonly RuntimeSpanEvidence[],
  consumedSpanIds: ReadonlySet<string>,
  stepIndex: number,
  toolIndex: number,
  dynamicInstanceName: string,
): RuntimeSpanEvidence | undefined {
  const matchKeys = new Set(getTemplateMatchKeys(template));
  for (const span of spans) {
    if (consumedSpanIds.has(span.spanId)) {
      continue;
    }
    if (!matchKeys.has(span.anchorKey)) {
      continue;
    }
    if (stepIndex >= 0 && span.stepIndex >= 0 && span.stepIndex !== stepIndex) {
      continue;
    }
    if (toolIndex >= 0 && span.toolIndex !== undefined && span.toolIndex >= 0 && span.toolIndex !== toolIndex) {
      continue;
    }
    if (dynamicInstanceName.length > 0 && span.instanceKey !== undefined && span.instanceKey !== dynamicInstanceName) {
      continue;
    }
    return span;
  }
  return undefined;
}

/**
 * 将静态 AST 调用链与运行时跨度按确定性算法合流为完整 `StackDocChain`。
 * @param input 静态模板链、运行时跨度、参数快照、插件顺序及会话筛选选项。
 * @returns 确定性合流后的完整调用链。
 */
export function mergeStackDocChain(input: MergeStackDocChainInput): StackDocChain {
  const templateById = new Map<string, StackDocNode>();
  for (const node of input.staticChain.nodes) {
    templateById.set(node.anchorId, node);
    templateById.set(node.id, node);
  }

  const targetSessionId = (input.sessionId ?? input.staticChain.sessionId ?? '').trim();
  const targetTurnId = (input.turnId ?? input.staticChain.turnId ?? '').trim();
  const filteredSpans = input.spans.filter((span) => {
    if (input.staticChain.chainId === 'boot') return true;
    if (targetTurnId.length > 0) return span.turnId === targetTurnId;
    if (targetSessionId.length === 0) return true;

    return span.sessionId === targetSessionId;
  });
  const sortedSpans = sortSpansDeterministically(filteredSpans);

  const paramsBySpanId = new Map<string, StackDocNodeParams>();
  for (const pair of input.nodeParams) {
    paramsBySpanId.set(pair.spanId, pair);
  }

  const workingNodes = new Map<string, WorkingNode>();
  const consumedSpanIds = new Set<string>();
  const spanIdToNodeId = new Map<string, string>();
  const observedSteps = collectObservedStepIndices(sortedSpans, input.maxSteps);
  const observedPluginOrder = input.pluginOrder ?? [];
  const revealSecrets = input.revealSecrets === true;

  /**
   * 递归展开静态模板节点并绑定匹配的运行时跨度证据。
   */
  const expandTemplate = (
    templateId: string,
    parentId: string,
    parentInstancePath: string,
    orderInParent: number,
    stepIndex: number,
    toolIndex: number,
  ): string[] => {
    const template = templateById.get(templateId);
    if (template === undefined) return [];

    //M 1. 循环模板（step / tool）：有真实步数时按运行时实例展开，否则保留单一静态模板节点。
    if (template.repeat !== null && template.repeat.kind === 'loop') {
      const counterKey = template.repeat.counterKey;
      let indices: number[] = [];
      if (counterKey === 'step') {
        indices = observedSteps;
      }
      if (counterKey === 'tool' && stepIndex >= 0) {
        indices = collectObservedToolIndices(sortedSpans, stepIndex);
      }

      if (indices.length > 0) {
        const createdIds: string[] = [];
        for (let i = 0; i < indices.length; i += 1) {
          const idxVal = indices[i];
          const seg = `${counterKey}#${String(idxVal)}`;
          const nextPath = joinInstancePath(parentInstancePath, seg);
          let nextStep = stepIndex;
          if (counterKey === 'step') {
            nextStep = idxVal;
          }
          let nextTool = toolIndex;
          if (counterKey === 'tool') {
            nextTool = idxVal;
          }
          const instNode = cloneTemplateAsWorkingNode(template, parentId, nextPath, i);
          const matchedSpan = findMatchingSpan(template, sortedSpans, consumedSpanIds, nextStep, nextTool, '');
          if (matchedSpan !== undefined) {
            consumedSpanIds.add(matchedSpan.spanId);
            spanIdToNodeId.set(matchedSpan.spanId, instNode.id);
            bindEvidenceToNode(instNode, matchedSpan, paramsBySpanId, revealSecrets);
          }
          workingNodes.set(instNode.id, instNode);
          let childOrd = 0;
          for (const childTplId of template.childIds) {
            const childInstIds = expandTemplate(
              childTplId,
              instNode.id,
              nextPath,
              childOrd,
              nextStep,
              nextTool,
            );
            instNode.childIds.push(...childInstIds);
            childOrd += childInstIds.length;
          }
          createdIds.push(instNode.id);
        }
        return createdIds;
      }
    }

    //M 2. 动态列表模板（如插件挂载循环）：取运行时顺序与静态拓扑清单的并集。
    if (template.repeat !== null && template.repeat.kind === 'dynamic_list') {
      const containerNode = cloneTemplateAsWorkingNode(template, parentId, parentInstancePath, orderInParent);
      const containerSpan = findMatchingSpan(template, sortedSpans, consumedSpanIds, stepIndex, toolIndex, '');
      if (containerSpan !== undefined) {
        consumedSpanIds.add(containerSpan.spanId);
        spanIdToNodeId.set(containerSpan.spanId, containerNode.id);
        bindEvidenceToNode(containerNode, containerSpan, paramsBySpanId, revealSecrets);
      }
      workingNodes.set(containerNode.id, containerNode);

      const staticList = template.repeat.staticInstances;
      const staticSet = new Set<string>(staticList);
      const runtimeSet = new Set<string>(observedPluginOrder);
      const unionOrder: string[] = [];
      for (const name of observedPluginOrder) {
        if (!unionOrder.includes(name)) {
          unionOrder.push(name);
        }
      }
      for (const name of staticList) {
        if (!unionOrder.includes(name)) {
          unionOrder.push(name);
        }
      }

      const counterKey = template.repeat.counterKey;
      const hasRuntimeList = observedPluginOrder.length > 0;
      for (let i = 0; i < unionOrder.length; i += 1) {
        const itemName = unionOrder[i];
        const seg = `${counterKey}#${itemName}`;
        const itemPath = joinInstancePath(parentInstancePath, seg);
        const itemAnchorId = `${template.anchorId}/${itemName}`;
        const inStatic = staticSet.has(itemName);
        const inRuntime = runtimeSet.has(itemName);

        const matchedSpan = findMatchingSpan(
          { ...template, anchorId: itemAnchorId, symbol: itemName },
          sortedSpans,
          consumedSpanIds,
          stepIndex,
          toolIndex,
          itemName,
        );

        let itemEvidenceSource: StackDocEvidenceSource = 'static_ast';
        let itemRuntimeEvidence: RuntimeSpanEvidence | null = null;
        if (inRuntime && inStatic) {
          itemEvidenceSource = 'hybrid_merged';
          itemRuntimeEvidence = {
            spanId: matchedSpan?.spanId ?? `plugin:${itemName}`,
            parentSpanId: matchedSpan?.parentSpanId ?? '',
            anchorKey: itemAnchorId,
            source: matchedSpan?.source ?? 'plugin_status',
            seq: matchedSpan?.seq ?? -1,
            startedAtMs: matchedSpan?.startedAtMs ?? 0,
            durationMs: matchedSpan?.durationMs ?? null,
            status: matchedSpan?.status ?? 'ok',
            sessionId: '',
            stepIndex: -1,
            instanceKey: itemName,
            blobHash: '',
            changedKeys: [],
          };
        }
        if (inRuntime && !inStatic) {
          itemEvidenceSource = 'runtime_captured';
          itemRuntimeEvidence = {
            spanId: matchedSpan?.spanId ?? `plugin:${itemName}`,
            parentSpanId: matchedSpan?.parentSpanId ?? '',
            anchorKey: itemAnchorId,
            source: matchedSpan?.source ?? 'plugin_status',
            seq: matchedSpan?.seq ?? -1,
            startedAtMs: matchedSpan?.startedAtMs ?? 0,
            durationMs: matchedSpan?.durationMs ?? null,
            status: matchedSpan?.status ?? 'ok',
            sessionId: '',
            stepIndex: -1,
            instanceKey: itemName,
            blobHash: '',
            changedKeys: [],
          };
        }
        if (!inRuntime && hasRuntimeList) {
          itemRuntimeEvidence = {
            spanId: `not_observed:${itemName}`,
            parentSpanId: '',
            anchorKey: itemAnchorId,
            source: 'plugin_status',
            seq: -1,
            startedAtMs: 0,
            durationMs: null,
            status: 'not_observed',
            sessionId: '',
            stepIndex: -1,
            instanceKey: itemName,
            blobHash: '',
            changedKeys: [],
          };
        }

        const itemNode: WorkingNode = {
          id: buildInstanceId(itemAnchorId, itemPath),
          anchorId: itemAnchorId,
          instancePath: itemPath,
          parentId: containerNode.id,
          childIds: [],
          depth: template.depth + 1,
          order: i,
          execKind: 'seq',
          dispatchMode: 'plugin',
          parallelGroupId: '',
          eventName: '',
          file: `src/plugins/${itemName}/index.ts`,
          startLine: 1,
          endLine: 1,
          symbol: `${itemName}.apply`,
          signature: `apply(ctx: Context, config?: unknown): void | Promise<void>`,
          docSummary: `按依赖拓扑挂载内置插件 ${itemName}`,
          docFull: `按依赖拓扑挂载内置插件 ${itemName}（src/plugins/${itemName}/index.ts）`,
          repeat: null,
          evidenceSource: itemEvidenceSource,
          paramsBefore: null,
          paramsAfter: null,
          paramDiff: [],
          diffSummary: paramDiff.createEmptyDiffSummary(),
          runtimeEvidence: itemRuntimeEvidence,
          unanchored: inRuntime && !inStatic,
        };
        if (matchedSpan !== undefined) {
          consumedSpanIds.add(matchedSpan.spanId);
          spanIdToNodeId.set(matchedSpan.spanId, itemNode.id);
          bindEvidenceToNode(itemNode, matchedSpan, paramsBySpanId, revealSecrets);
        }
        workingNodes.set(itemNode.id, itemNode);
        containerNode.childIds.push(itemNode.id);
      }
      return [containerNode.id];
    }

    //M 3. 普通静态节点：创建实例并尝试绑定对应跨度与 bootArgv 佐证。
    const node = cloneTemplateAsWorkingNode(template, parentId, parentInstancePath, orderInParent);
    const matchedSpan = findMatchingSpan(template, sortedSpans, consumedSpanIds, stepIndex, toolIndex, '');
    if (matchedSpan !== undefined) {
      consumedSpanIds.add(matchedSpan.spanId);
      spanIdToNodeId.set(matchedSpan.spanId, node.id);
      bindEvidenceToNode(node, matchedSpan, paramsBySpanId, revealSecrets);
    }

    //M Boot 链 spawn_backend 节点若有运行时 process.argv，用脱敏 argv 佐证并计算参数视图。
    if (
      input.staticChain.chainId === 'boot'
      && input.bootArgv !== undefined
      && input.bootArgv.length > 0
      && node.symbol.includes('spawn_backend')
      && node.runtimeEvidence === null
    ) {
      let launchMode = 'Binary';
      if (input.bootArgv.some((arg) => arg.endsWith('Main.ts'))) {
        launchMode = 'DevBun';
      }
      const argvSnapshot = paramDiff.redactParamSnapshot(
        {
          argv: input.bootArgv,
          mode: launchMode,
        },
        paramDiff.STACK_DOC_FULL_LIMITS,
      ).value;
      const diffRes = paramDiff.computeParamDiff({
        before: node.paramsBefore,
        after: argvSnapshot,
        alreadyRedacted: true,
        limits: paramDiff.STACK_DOC_FULL_LIMITS,
      });
      node.evidenceSource = 'hybrid_merged';
      node.paramsAfter = diffRes.after;
      node.paramDiff = diffRes.entries;
      node.diffSummary = diffRes.summary;
      node.runtimeEvidence = {
        spanId: 'boot:process_argv',
        parentSpanId: '',
        anchorKey: node.anchorId,
        source: 'process_argv',
        seq: 0,
        startedAtMs: 0,
        durationMs: null,
        status: 'ok',
        sessionId: '',
        stepIndex: -1,
        blobHash: '',
        changedKeys: ['argv'],
      };
    }

    workingNodes.set(node.id, node);
    let childOrd = 0;
    for (const childTplId of template.childIds) {
      const childInstIds = expandTemplate(
        childTplId,
        node.id,
        parentInstancePath,
        childOrd,
        stepIndex,
        toolIndex,
      );
      node.childIds.push(...childInstIds);
      childOrd += childInstIds.length;
    }
    return [node.id];
  };

  const expandedRootIds: string[] = [];
  for (let i = 0; i < input.staticChain.rootIds.length; i += 1) {
    const rootIds = expandTemplate(input.staticChain.rootIds[i], '', '', i, -1, -1);
    expandedRootIds.push(...rootIds);
  }

  //M 4. 挂载孤儿运行时跨度：沿 parentSpanId 查找最近已锚定祖先，绝不静默丢弃。
  const spanById = new Map<string, RuntimeSpanEvidence>();
  for (const span of sortedSpans) {
    spanById.set(span.spanId, span);
  }
  const fallbackRootId = expandedRootIds[0] ?? '';

  for (const span of sortedSpans) {
    if (consumedSpanIds.has(span.spanId)) {
      continue;
    }
    let attachParentId = fallbackRootId;
    let cursorParentSpanId = span.parentSpanId;
    let hops = 0;
    while (cursorParentSpanId.length > 0 && hops < 32) {
      hops += 1;
      const matchedNodeId = spanIdToNodeId.get(cursorParentSpanId);
      if (matchedNodeId !== undefined) {
        attachParentId = matchedNodeId;
        break;
      }
      const parentSpan = spanById.get(cursorParentSpanId);
      if (parentSpan === undefined) {
        break;
      }
      cursorParentSpanId = parentSpan.parentSpanId;
    }

    const orphanId = `unanchored:${span.anchorKey}@${span.spanId}`;
    const orphanNode: WorkingNode = {
      id: orphanId,
      anchorId: span.anchorKey,
      instancePath: span.spanId,
      parentId: attachParentId,
      childIds: [],
      depth: 0,
      order: 9999,
      execKind: 'seq',
      dispatchMode: 'call',
      parallelGroupId: '',
      eventName: '',
      file: '(runtime)',
      startLine: 0,
      endLine: 0,
      symbol: span.anchorKey,
      signature: '',
      docSummary: '',
      repeat: null,
      evidenceSource: 'runtime_captured',
      paramsBefore: null,
      paramsAfter: null,
      paramDiff: [],
      diffSummary: paramDiff.createEmptyDiffSummary(),
      runtimeEvidence: span,
      unanchored: true,
    };
    bindEvidenceToNode(orphanNode, span, paramsBySpanId, revealSecrets);
    orphanNode.evidenceSource = 'runtime_captured';
    workingNodes.set(orphanId, orphanNode);
    spanIdToNodeId.set(span.spanId, orphanId);
    consumedSpanIds.add(span.spanId);

    const parentNode = workingNodes.get(attachParentId);
    if (parentNode !== undefined) {
      parentNode.childIds.push(orphanId);
    }
    if (parentNode === undefined) {
      orphanNode.parentId = '';
      expandedRootIds.push(orphanId);
    }
  }

  //M 5. 确定性子节点排序与 DFS 先序重算 depth。
  for (const node of workingNodes.values()) {
    if (node.childIds.length <= 1) {
      continue;
    }
    const isConcurrent = node.execKind === 'parallel' || node.execKind === 'event';
    node.childIds.sort((aId, bId) => {
      const aNode = workingNodes.get(aId);
      const bNode = workingNodes.get(bId);
      if (aNode === undefined || bNode === undefined) return aId.localeCompare(bId);

      if (isConcurrent) {
        const aStart = aNode.runtimeEvidence?.startedAtMs ?? Number.MAX_SAFE_INTEGER;
        const bStart = bNode.runtimeEvidence?.startedAtMs ?? Number.MAX_SAFE_INTEGER;
        if (aStart !== bStart) return aStart - bStart;

        const aSpan = aNode.runtimeEvidence?.spanId ?? aNode.id;
        const bSpan = bNode.runtimeEvidence?.spanId ?? bNode.id;
        return aSpan.localeCompare(bSpan);
      }

      if (aNode.order !== bNode.order) return aNode.order - bNode.order;

      const aSeq = aNode.runtimeEvidence?.seq ?? Number.MAX_SAFE_INTEGER;
      const bSeq = bNode.runtimeEvidence?.seq ?? Number.MAX_SAFE_INTEGER;
      if (aSeq !== bSeq) return aSeq - bSeq;

      return aNode.id.localeCompare(bNode.id);
    });
  }

  const orderedFlat: StackDocNode[] = [];
  const visited = new Set<string>();
  const dfsCollect = (nodeId: string, depth: number): void => {
    if (visited.has(nodeId)) return;

    const node = workingNodes.get(nodeId);
    if (node === undefined) return;

    visited.add(nodeId);
    node.depth = depth;
    orderedFlat.push({
      id: node.id,
      anchorId: node.anchorId,
      instancePath: node.instancePath,
      parentId: node.parentId,
      childIds: [...node.childIds],
      depth: node.depth,
      order: node.order,
      execKind: node.execKind,
      dispatchMode: node.dispatchMode,
      parallelGroupId: node.parallelGroupId,
      eventName: node.eventName,
      gateOrder: node.gateOrder,
      file: node.file,
      startLine: node.startLine,
      endLine: node.endLine,
      symbol: node.symbol,
      signature: node.signature,
      docSummary: node.docSummary,
      ...(node.docFull !== undefined && { docFull: node.docFull }),
      repeat: node.repeat,
      evidenceSource: node.evidenceSource,
      paramsBefore: node.paramsBefore,
      paramsAfter: node.paramsAfter,
      paramDiff: node.paramDiff,
      diffSummary: node.diffSummary,
      runtimeEvidence: node.runtimeEvidence,
      unanchored: node.unanchored,
    });
    for (const childId of node.childIds) {
      dfsCollect(childId, depth + 1);
    }
  };

  for (const rootId of expandedRootIds) {
    dfsCollect(rootId, 0);
  }

  return {
    chainId: input.staticChain.chainId,
    rootIds: expandedRootIds,
    nodes: orderedFlat,
    runtimeSpanCount: consumedSpanIds.size,
    sessionId: targetSessionId,
    ...(targetTurnId.length > 0 && { turnId: targetTurnId }),
  };
}
