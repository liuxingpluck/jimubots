/**
 * JimuBots #374 调用栈分层文档执行态过滤与纯中文派发语义辅助库（apps/stack-doc/StackDocFilter.ts）：
 * 1. 对话链路「仅看走过的」纯函数剪枝：保留实际执行节点（`evidenceSource !== 'static_ast'`）及其完整祖先链，
 *    彻底隐藏未执行的同级渠道分支（如 HTTP 轮次中隐藏飞书与中继分支）；
 * 2. 核心检查点视觉高亮判定：具备运行时跨度时，仅实际执行过的核心检查点亮金色边框，未执行节点一律暗灰；
 * 3. 纯中文派发语义徽章映射：将底层 `seq` / `event` / `gate(serial)` / `parallel` / `external_shell` 译为一眼看懂的中文。
 */
import type {
  StackDocChain,
  StackDocDispatchMode,
  StackDocExecKind,
  StackDocNode,
} from '../../src/types/StackDoc.ts';
import type {
  StackDocFilterOptions,
  VisibleStackRow,
} from './StackDocView.ts';
import * as stackDocView from './StackDocView.ts';

/** `computeFilteredVisibleRows` 单对象入参（遵循 `#783`）。 */
export interface ComputeFilteredVisibleRowsInput {
  readonly chain: StackDocChain;                   /** 原始调用链（启动链或对话链） */
  readonly filter: StackDocFilterOptions;          /** 展开深度、手动覆盖、搜索词与步骤筛选配置 */
  readonly executedOnly: boolean;                  /** 是否启用「仅看本轮走过的」分支剪枝 */
}

/** `shouldHighlightCoreCheckpoint` 单对象入参。 */
export interface ShouldHighlightCoreCheckpointInput {
  readonly node: StackDocNode;                     /** 待判断的调用栈节点 */
  readonly hasRuntimeSpans: boolean;               /** 当前调用链是否具备至少一条运行时跨度 */
}

/**
 * 判断调用链是否包含真实运行时跨度（`runtimeSpanCount > 0` 或存在非 `static_ast` 的实测节点）。
 * @param chain 目标调用链。
 * @returns 具备运行时跨度返回 true。
 */
export function hasChainRuntimeSpans(chain: StackDocChain | undefined): boolean {
  if (chain === undefined) return false;
  if (chain.runtimeSpanCount > 0) return true;

  return chain.nodes.some((node) => isExecutedRuntimeNode(node));
}

/**
 * 判断单个节点在当前调用链中是否真实执行过（排除静态 AST 蓝图节点与 `not_observed` 未启用占位）。
 * @param node 目标调用栈节点。
 * @returns 实际执行过返回 true。
 */
export function isExecutedRuntimeNode(node: StackDocNode): boolean {
  if (node.evidenceSource === 'static_ast') return false;
  if (node.runtimeEvidence?.status === 'not_observed') return false;

  return true;
}

/**
 * 将调用链裁剪为「实际执行节点 + 全部祖先路径」子集，隐藏所有未执行的同级分支（如飞书/中继分支）。
 * 若调用链没有任何运行时跨度，则原样返回完整静态链。
 * @param chain 目标调用链。
 * @returns 裁剪后的调用链对象（无运行时跨度时直接返回入参）。
 */
export function filterChainToExecutedSubtree(chain: StackDocChain): StackDocChain {
  if (!hasChainRuntimeSpans(chain)) return chain;

  const nodeById = new Map<string, StackDocNode>();
  for (const node of chain.nodes) {
    nodeById.set(node.id, node);
  }

  const keptIds = new Set<string>();
  for (const node of chain.nodes) {
    if (!isExecutedRuntimeNode(node)) {
      continue;
    }
    keptIds.add(node.id);
    let cursor: StackDocNode | undefined = node;
    let hops = 0;
    while (cursor !== undefined && cursor.parentId.length > 0 && hops < 64) {
      hops += 1;
      keptIds.add(cursor.parentId);
      cursor = nodeById.get(cursor.parentId);
    }
  }

  if (keptIds.size === 0) return chain;

  const filteredNodes: StackDocNode[] = [];
  for (const node of chain.nodes) {
    if (!keptIds.has(node.id)) {
      continue;
    }
    filteredNodes.push({
      ...node,
      childIds: node.childIds.filter((cid) => keptIds.has(cid)),
    });
  }

  return {
    ...chain,
    rootIds: chain.rootIds.filter((rid) => keptIds.has(rid)),
    nodes: filteredNodes,
  };
}

/**
 * 结合「仅看走过的」剪枝与常规搜索/展开逻辑，计算最终可见调用栈行列表。
 * @param input 调用链、过滤配置及 `executedOnly` 开关。
 * @returns 按 DFS 先序排列的可见行数组。
 */
export function computeFilteredVisibleRows(input: ComputeFilteredVisibleRowsInput): VisibleStackRow[] {
  const effectiveChain = input.executedOnly
    ? filterChainToExecutedSubtree(input.chain)
    : input.chain;

  return stackDocView.computeVisibleRows({
    chain: effectiveChain,
    filter: input.filter,
  });
}

/**
 * 判断节点是否应当渲染亮金色「核心」检查点高亮边框：
 * - 纯静态视图（`hasRuntimeSpans === false`）保留全部 6 大核心检查点高亮；
 * - 含运行时跨度的实测视图中，仅实际执行过的节点才亮金色边框，未执行的核心检查点保持暗灰态。
 * @param input 节点与链路运行时跨度标记。
 * @returns 允许高亮亮金色边框返回 true。
 */
export function shouldHighlightCoreCheckpoint(input: ShouldHighlightCoreCheckpointInput): boolean {
  const coreInfo = stackDocView.getCoreCheckpointInfo(input.node);
  if (coreInfo === null) return false;
  if (!input.hasRuntimeSpans) return true;

  return isExecutedRuntimeNode(input.node);
}

/**
 * 将执行语义与 Cordis 派发方式映射为通俗直白的纯中文徽章文案（#374）。
 * @param kind 节点执行语义枚举。
 * @param dispatchMode 可选 Cordis 派发模式。
 * @returns 紧凑中文派发标签。
 */
export function formatExecKindLabel(
  kind: StackDocExecKind,
  dispatchMode?: StackDocDispatchMode,
): string {
  if (kind === 'entry') return '入口';
  if (kind === 'gate' || dispatchMode === 'serial') return '顺序关卡 serial';
  if (kind === 'event' || dispatchMode === 'emit') return '广播通知 emit';
  if (kind === 'parallel' || dispatchMode === 'parallel') return '并行广播';
  if (kind === 'external_shell') return '桌面外壳';

  return '直接调用';
}
