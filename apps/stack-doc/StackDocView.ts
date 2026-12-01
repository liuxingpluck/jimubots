/**
 * JimuBots #266 调用栈分层文档视图纯状态计算库（apps/stack-doc/StackDocView.ts）：
 * 1. 纯函数计算展开/折叠（`expandDepth` 与手动 `overrides` 优先级）、祖先保留过滤、关键词匹配与步骤筛选；
 * 2. 校验本地导入 JSON 数据包（5 MiB 上限 + `schemaVersion === 1`）；
 * 3. 无 DOM 依赖，可直接由单元测试断言所有树形过滤与展开语义。
 */
import type {
  ParamDiffEntry,
  StackDocBundle,
  StackDocChain,
  StackDocNode,
} from '../../src/types/StackDoc.ts';

/** 视图过滤配置。 */
export interface StackDocFilterOptions {
  readonly expandDepth: number;                              /** 全局层级展开深度（0 / 1 / 2 / 3 / Infinity） */
  readonly overrides: ReadonlyMap<string, boolean>;          /** 用户手动展开/折叠覆盖（优先级高于 expandDepth） */
  readonly onlyChangedParams: boolean;                       /** 仅看存在参数变化的帧及其祖先 */
  readonly onlyFourGates: boolean;                           /** 仅看四关口节点及其祖先和子节点 */
  readonly onlyCaptured: boolean;                            /** 仅看真实捕获/合流的帧及其祖先 */
  readonly searchQuery: string;                              /** 关键词搜索（symbol / file / docSummary / paramDiff.path） */
  readonly stepFilter: string;                               /** 步骤过滤（'all' 或 'step#0' 等） */
}

/** 渲染列表中的单行可见节点元数据。 */
export interface VisibleStackRow {
  readonly node: StackDocNode;                               /** 节点完整数据 */
  readonly isExpanded: boolean;                              /** 当前是否处于展开态 */
  readonly hasVisibleChildren: boolean;                      /** 当前过滤下是否存在可见子节点 */
  readonly isMatchHighlight: boolean;                        /** 是否直接命中过滤条件或搜索关键词 */
  readonly ancestorIds: readonly string[];                   /** 按 depth=0..d-1 排列的祖先 ID 列表（供点击缩进轨道折叠） */
}

/** `computeVisibleRows` 单对象入参（遵循 `#783`）。 */
export interface ComputeVisibleRowsInput {
  readonly chain: StackDocChain;                             /** 目标调用链 */
  readonly filter: StackDocFilterOptions;                    /** 展开与过滤条件 */
}

/** 本地导入 JSON 文件硬上限（5 MiB）。 */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

/**
 * 判断节点是否存在非空参数差异（新增/变更/删除/脱敏任一项 > 0）。
 * @param node 目标节点。
 * @returns 存在参数差异返回 true。
 */
export function hasParamChanges(node: StackDocNode): boolean {
  const s = node.diffSummary;
  return s.added + s.changed + s.removed + s.redacted > 0 || node.paramDiff.length > 0;
}

/**
 * 判断节点是否为真实捕获或 AST+实测合流节点。
 * @param node 目标节点。
 * @returns 具备运行时证据返回 true。
 */
export function isCapturedNode(node: StackDocNode): boolean {
  return node.evidenceSource === 'runtime_captured' || node.evidenceSource === 'hybrid_merged';
}

/**
 * 判断单个节点是否直接命中关键词查询（覆盖 symbol / file / docSummary / eventName / paramDiff.path）。
 * @param node 目标节点。
 * @param lowerQuery 小写裁剪后的关键词。
 * @returns 命中返回 true。
 */
export function matchesSearchQuery(node: StackDocNode, lowerQuery: string): boolean {
  if (lowerQuery.length === 0) return true;
  if (node.symbol.toLowerCase().includes(lowerQuery)) return true;
  if (node.file.toLowerCase().includes(lowerQuery)) return true;
  if (node.docSummary.toLowerCase().includes(lowerQuery)) return true;
  if (node.eventName.toLowerCase().includes(lowerQuery)) return true;
  if (node.instancePath.toLowerCase().includes(lowerQuery)) return true;

  for (const entry of node.paramDiff as readonly ParamDiffEntry[]) {
    if (entry.path.toLowerCase().includes(lowerQuery)) return true;
  }
  return false;
}

/**
 * 从调用链中提取所有观测到的推理步标签（如 `['step#0', 'step#1']`）。
 * @param chain 目标调用链。
 * @returns 有序去重的步骤标识数组。
 */
export function extractStepTags(chain: StackDocChain): string[] {
  const seen = new Set<string>();
  const re = /(step#\d+)/u;
  for (const node of chain.nodes) {
    const m = re.exec(node.instancePath);
    if (m !== null && m[1] !== undefined) {
      seen.add(m[1]);
    }
  }
  return [...seen].sort((a, b) => {
    const aNum = Number(a.slice(5));
    const bNum = Number(b.slice(5));
    return aNum - bNum;
  });
}

/**
 * 判断单个节点在当前展开深度与用户覆盖表下是否展开。
 * @param nodeId 节点 ID。
 * @param depth 节点深度。
 * @param expandDepth 全局展开深度。
 * @param overrides 手动覆盖映射。
 * @returns 展开返回 true。
 */
export function resolveNodeExpanded(
  nodeId: string,
  depth: number,
  expandDepth: number,
  overrides: ReadonlyMap<string, boolean>,
): boolean {
  const manual = overrides.get(nodeId);
  if (manual !== undefined) return manual;

  return depth < expandDepth;
}

/**
 * 纯函数计算当前应当渲染的可见调用栈行列表：
 * - 任何过滤命中节点时，其全部祖先链强制保持可见，保证路径完整；
 * - 「仅看四关口」额外保留关口节点的直接与后代子节点（监听器列表）；
 * - 展开/折叠严格尊重 `overrides` 优先于 `expandDepth`。
 * @param input 调用链与过滤/展开配置。
 * @returns 按 DFS 顺序排列的可见行数组。
 */
export function computeVisibleRows(input: ComputeVisibleRowsInput): VisibleStackRow[] {
  const { chain, filter } = input;
  const nodeById = new Map<string, StackDocNode>();
  for (const node of chain.nodes) {
    nodeById.set(node.id, node);
  }

  const lowerQuery = filter.searchQuery.trim().toLowerCase();
  const hasActiveFilter =
    filter.onlyChangedParams
    || filter.onlyFourGates
    || filter.onlyCaptured
    || lowerQuery.length > 0
    || (filter.stepFilter !== 'all' && filter.stepFilter.length > 0);

  const keptIds = new Set<string>();
  const directMatchIds = new Set<string>();

  const markAncestors = (nodeId: string): void => {
    let cursor = nodeById.get(nodeId);
    let hops = 0;
    while (cursor !== undefined && cursor.parentId.length > 0 && hops < 64) {
      hops += 1;
      keptIds.add(cursor.parentId);
      cursor = nodeById.get(cursor.parentId);
    }
  };

  const markDescendants = (nodeId: string): void => {
    const stack: string[] = [nodeId];
    while (stack.length > 0) {
      const currId = stack.pop();
      if (currId === undefined) {
        continue;
      }
      const curr = nodeById.get(currId);
      if (curr === undefined) {
        continue;
      }
      for (const childId of curr.childIds) {
        keptIds.add(childId);
        stack.push(childId);
      }
    }
  };

  if (!hasActiveFilter) {
    for (const node of chain.nodes) {
      keptIds.add(node.id);
    }
  }

  if (hasActiveFilter) {
    for (const node of chain.nodes) {
      if (filter.onlyChangedParams && !hasParamChanges(node)) {
        continue;
      }
      if (filter.onlyCaptured && !isCapturedNode(node)) {
        continue;
      }
      if (filter.onlyFourGates && node.execKind !== 'gate') {
        continue;
      }
      if (filter.stepFilter !== 'all' && filter.stepFilter.length > 0) {
        const hasStepInPath = node.instancePath.includes(filter.stepFilter);
        if (!hasStepInPath) {
          continue;
        }
      }
      if (!matchesSearchQuery(node, lowerQuery)) {
        continue;
      }
      directMatchIds.add(node.id);
      keptIds.add(node.id);
      markAncestors(node.id);
      if (filter.onlyFourGates && node.execKind === 'gate') {
        markDescendants(node.id);
      }
    }
  }

  const rows: VisibleStackRow[] = [];
  const walk = (nodeId: string, ancestorChain: readonly string[]): void => {
    if (!keptIds.has(nodeId)) return;

    const node = nodeById.get(nodeId);
    if (node === undefined) return;

    const visibleChildIds = node.childIds.filter((cid) => keptIds.has(cid));
    const hasVisibleChildren = visibleChildIds.length > 0;
    const forceExpandForFilter = hasActiveFilter && !filter.overrides.has(node.id);
    let isExpanded = resolveNodeExpanded(node.id, node.depth, filter.expandDepth, filter.overrides);
    if (forceExpandForFilter) {
      isExpanded = true;
    }

    rows.push({
      node,
      isExpanded,
      hasVisibleChildren,
      isMatchHighlight: hasActiveFilter && directMatchIds.has(node.id),
      ancestorIds: ancestorChain,
    });

    if (isExpanded && hasVisibleChildren) {
      const nextAncestors = [...ancestorChain, node.id];
      for (const childId of visibleChildIds) {
        walk(childId, nextAncestors);
      }
    }
  };

  for (const rootId of chain.rootIds) {
    walk(rootId, []);
  }
  return rows;
}

/**
 * 校验用户导入的本地 JSON 文本是否为合法 `StackDocBundle`（`schemaVersion === 1` 且 ≤ 5 MiB）。
 * @param rawText 原始 JSON 文本。
 * @returns 校验结果（成功返回 `imported` 模式数据包，失败返回中文错误信息）。
 */
export function parseImportedStackDocJson(rawText: string):
  | { readonly ok: true; readonly bundle: StackDocBundle }
  | { readonly ok: false; readonly message: string } {
  const byteSize = new TextEncoder().encode(rawText).byteLength;
  if (byteSize > MAX_IMPORT_BYTES) {
    return { ok: false, message: '导入 JSON 超过 5 MiB 上限，已拒绝解析' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, message: 'JSON 语法解析失败，请检查文件内容' };
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, message: '导入内容必须为 JSON 对象' };
  }
  const obj = parsed as Record<string, unknown>;
  let candidate: Record<string, unknown> = obj;
  if (typeof obj.bundle === 'object' && obj.bundle !== null) {
    candidate = obj.bundle as Record<string, unknown>;
  }

  const meta = candidate.meta as Record<string, unknown> | undefined;
  if (meta === undefined || meta.schemaVersion !== 1) {
    return { ok: false, message: '缺少或不支持的 meta.schemaVersion（仅支持 schemaVersion === 1）' };
  }
  if (!Array.isArray(candidate.chains) || candidate.chains.length === 0) {
    return { ok: false, message: '缺少有效的 chains 调用链数组' };
  }

  const typed = candidate as unknown as StackDocBundle;
  return {
    ok: true,
    bundle: {
      ...typed,
      evidenceMode: 'imported',
      downgradeReason: 'imported_local',
    },
  };
}
