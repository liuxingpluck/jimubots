/**
 * 积木 AI N 层调用树轨迹构建与默认关键主干展开解析器（归位 web/shared/）：
 * 1. 优先消费后端返回的 StructuredTraceStep[]（按 parentSpanId / depth 构造真 N 层嵌套树）；
 * 2. 当 treeSteps 为空时平滑回退到既有 TraceTimelineParser 纯文本竖线日志解析结果；
 * 3. 提供关键主干智能默认展开策略（collectDefaultExpandedBranchIds）与树统计工具；
 * 4. 调用方：web/shared/SessionLogDrawer.tsx、web/shared/TraceStepCards.tsx。
 */
import type * as types from '../types/Types.ts';
import * as traceParser from './TraceTimelineParser.ts';

/** 统一 N 层树形轨迹渲染节点模型。 */
export interface TraceTreeNode {
  /** 节点渲染唯一 ID。 */
  readonly id: string;
  /** 调用跨度唯一 ID。 */
  readonly spanId: string;
  /** 父跨度唯一 ID（根为空串）。 */
  readonly parentSpanId: string;
  /** 实际嵌套渲染深度（0 为根层）。 */
  depth: number;
  /** 触发时钟 HH:mm:ss.SSS。 */
  readonly time: string;
  /** 类别标签（ENTRY / CALL / EMIT / HANDLE / HTTP / READ / ERROR）。 */
  readonly tag: string;
  /** 发起调用来源插件或模块名。 */
  readonly from: string;
  /** 目标函数或事件主体。 */
  readonly target: string;
  /** 相对 src/ 的源码文件与行号定位。 */
  readonly source: string;
  /** 中文业务原因说明。 */
  readonly reason: string;
  /** 格式化后的耗时文本。 */
  readonly durationText: string;
  /** 附加返回值或参数摘要。 */
  readonly summary: string;
  /** [HANDLE] 响应的事件标识。 */
  readonly handledEvent?: string;
  /** 入口 HTTP API 标识（文本回退模式使用）。 */
  readonly entryEndpoint?: string;
  /** 入口经过函数链（文本回退模式使用）。 */
  readonly callChain?: readonly string[];
  /** 可选完整脱敏 JSON 快照文件引用。 */
  readonly payloadRef?: types.TracePayloadRef;
  /** 可选预设精简模板载荷。 */
  readonly template?: types.TraceStepTemplate;
  /** 是否存在错误或异常标记。 */
  readonly isError: boolean;
  /** 有序子节点列表（真 N 层嵌套）。 */
  readonly children: TraceTreeNode[];
}

/** 树形调用链结构统计信息。 */
export interface TraceTreeStats {
  /** 全部节点总数。 */
  readonly totalCount: number;
  /** 最大嵌套深度（0 起）。 */
  readonly maxDepth: number;
  /** 所有拥有子节点的分支 ID 列表。 */
  readonly branchIds: readonly string[];
}

/** 载荷快照相对路径提取正则。 */
const PAYLOAD_PATH_RE = /(?:^|\/)payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)$/u;

/** 文本内嵌 JSON 引用正则。 */
const PAYLOAD_TEXT_RE = /payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)/u;

/**
 * 解析结构化或字符串形式 payloadRef 为标准 TracePayloadRef 引用对象。
 * @param raw 原始 payloadRef 值。
 * @returns 规范化载荷引用或 undefined。
 */
function parseStructuredPayloadRef(raw: unknown): types.TracePayloadRef | undefined {
  if (raw === undefined || raw === null) return undefined;

  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const date = rec.date;
    const file = rec.file;
    const relPath = rec.relPath;
    if (typeof date === 'string' && typeof file === 'string' && date.length === 8 && file.length > 0) {
      let resolvedRel = `../payloads/${date}/${file}`;
      if (typeof relPath === 'string' && relPath.length > 0) {
        resolvedRel = relPath;
      }
      return { date, file, relPath: resolvedRel };
    }
    return undefined;
  }

  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    const hit = PAYLOAD_PATH_RE.exec(trimmed);
    let match = hit;
    if (match === null) {
      match = PAYLOAD_TEXT_RE.exec(trimmed);
    }
    if (match !== null) {
      const datePart = match[1];
      const filePart = match[2];
      if (datePart !== undefined && filePart !== undefined) {
        return {
          date: datePart,
          file: filePart,
          relPath: `../payloads/${datePart}/${filePart}`,
        };
      }
    }
  }
  return undefined;
}

/**
 * 将毫秒数值或耗时字符串规整为紧凑展示标签。
 * @param raw 原始 durationMs 字段值。
 * @returns 格式化耗时文本或空串。
 */
function formatTraceDuration(raw: number | string | undefined): string {
  if (raw === undefined) return '';
  if (typeof raw === 'string') return raw.trim();
  if (!Number.isFinite(raw) || raw < 0) return '';
  if (raw < 10) return `${raw.toFixed(1)}ms`;
  if (raw < 1000) return `${String(Math.round(raw))}ms`;

  return `${(raw / 1000).toFixed(2)}s`;
}

/**
 * 判定预设模板是否指向错误状态（tool_exec 报错或状态迁移至 failed）。
 * @param tpl 可选精简模板对象。
 * @returns 是否错误标记。
 */
function isTemplateError(tpl: types.TraceStepTemplate | undefined): boolean {
  if (tpl === undefined) return false;

  const rec = tpl as unknown as Record<string, unknown>;
  if (rec.isError === true) return true;
  if (rec.toState === 'failed') return true;

  return false;
}

/**
 * 递归规范化树节点最终展示深度（根为 0，每下钻一级加 1）。
 * @param node 当前节点。
 * @param depth 当前实际深度。
 */
function normalizeTreeDepth(node: TraceTreeNode, depth: number): void {
  node.depth = depth;
  for (const child of node.children) {
    normalizeTreeDepth(child, depth + 1);
  }
}

/**
 * 由后端结构化 treeSteps 组装真 N 层嵌套调用树（优先按 parentSpanId，缺失时按 depth 栈兜底）。
 * @param steps 后端返回的结构化轨迹步骤数组。
 * @returns 顶层根节点列表。
 */
function buildFromStructuredSteps(steps: readonly types.StructuredTraceStep[]): TraceTreeNode[] {

  //==========================================================
  //  1. 按递增 seq 稳定性排序并构造所有渲染节点索引表
  //==========================================================
  const sorted = [...steps].sort((a, b) => a.seq - b.seq);
  const bySpanId = new Map<string, TraceTreeNode>();
  const orderedNodes: Array<{
    readonly node: TraceTreeNode;
    readonly rawDepth: number;
  }> = [];

  for (let idx = 0; idx < sorted.length; idx += 1) {
    const step = sorted[idx];
    if (step === undefined) {
      continue;
    }
    let cleanSpanId = '';
    if (typeof step.spanId === 'string') {
      cleanSpanId = step.spanId.trim();
    }
    let cleanParentId = '';
    if (typeof step.parentSpanId === 'string') {
      cleanParentId = step.parentSpanId.trim();
    }
    let cleanTag = 'LOG';
    if (typeof step.kind === 'string' && step.kind.trim().length > 0) {
      cleanTag = step.kind.trim().toUpperCase();
    }
    let nodeId = `span-${String(step.seq)}-${String(idx)}`;
    if (cleanSpanId.length > 0) {
      nodeId = cleanSpanId;
    }
    let rawDepth = 0;
    if (typeof step.depth === 'number' && Number.isFinite(step.depth) && step.depth > 0) {
      rawDepth = Math.floor(step.depth);
    }

    let timeText = '';
    if (typeof step.time === 'string') {
      timeText = step.time;
    }
    let fromText = '';
    if (typeof step.from === 'string') {
      fromText = step.from;
    }
    let targetText = '';
    if (typeof step.target === 'string') {
      targetText = step.target;
    }
    let sourceText = '';
    if (typeof step.source === 'string') {
      sourceText = step.source;
    }
    let reasonText = '';
    if (typeof step.reason === 'string') {
      reasonText = step.reason;
    }
    let summaryText = '';
    if (typeof step.summary === 'string') {
      summaryText = step.summary;
    }

    const isErr = cleanTag === 'ERROR' || isTemplateError(step.template);
    const node: TraceTreeNode = {
      id: nodeId,
      spanId: cleanSpanId,
      parentSpanId: cleanParentId,
      depth: rawDepth,
      time: timeText,
      tag: cleanTag,
      from: fromText,
      target: targetText,
      source: sourceText,
      reason: reasonText,
      durationText: formatTraceDuration(step.durationMs),
      summary: summaryText,
      payloadRef: parseStructuredPayloadRef(step.payloadRef),
      template: step.template,
      isError: isErr,
      children: [],
    };
    if (cleanSpanId.length > 0 && !bySpanId.has(cleanSpanId)) {
      bySpanId.set(cleanSpanId, node);
    }
    orderedNodes.push({ node, rawDepth });
  }

  //==========================================================
  //  2. 依据 parentSpanId 挂载父子关系（缺失时按 rawDepth 栈兜底挂载）
  //==========================================================
  const roots: TraceTreeNode[] = [];
  const depthStack: Array<{ readonly depth: number; readonly node: TraceTreeNode }> = [];

  for (const item of orderedNodes) {
    const { node, rawDepth } = item;
    let attached = false;
    if (node.parentSpanId.length > 0 && node.parentSpanId !== node.spanId) {
      const parentNode = bySpanId.get(node.parentSpanId);
      if (parentNode !== undefined) {
        parentNode.children.push(node);
        attached = true;
      }
    }

    if (!attached && rawDepth > 0) {
      while (depthStack.length > 0) {
        const top = depthStack[depthStack.length - 1];
        if (top !== undefined && top.depth >= rawDepth) {
          depthStack.pop();
          continue;
        }
        break;
      }
      const ancestor = depthStack[depthStack.length - 1];
      if (ancestor !== undefined) {
        ancestor.node.children.push(node);
        attached = true;
      }
    }

    if (!attached) {
      roots.push(node);
    }
    depthStack.push({ depth: rawDepth, node });
  }

  for (const root of roots) {
    normalizeTreeDepth(root, 0);
  }
  return roots;
}

/**
 * 将纯文本解析得到的 TraceStepNode 递归转换为统一 TraceTreeNode 树（回退兼容）。
 * @param step 文本解析轨迹节点。
 * @param depth 当前递归深度。
 * @returns 统一树节点。
 */
function convertParsedStep(step: traceParser.TraceStepNode, depth: number): TraceTreeNode {
  return {
    id: step.id,
    spanId: step.id,
    parentSpanId: '',
    depth,
    time: step.time,
    tag: step.tag,
    from: '',
    target: step.target,
    source: step.location,
    reason: step.reason,
    durationText: step.durationMs,
    summary: step.detail,
    handledEvent: step.handledEvent,
    entryEndpoint: step.entryEndpoint,
    callChain: step.callChain,
    payloadRef: step.payloadRef,
    isError: step.isError,
    children: step.children.map((child) => convertParsedStep(child, depth + 1)),
  };
}

/**
 * 优先由 treeSteps 构造 N 层调用树，无结构化数据时平滑回退解析纯文本竖线日志。
 * 调用方：web/shared/SessionLogDrawer.tsx。
 * @param input 结构化步骤数组与纯文本原始日志行数组。
 * @returns N 层嵌套调用树根节点数组。
 */
export function buildTraceTree(input: {
  /** 后端结构化树形轨迹步骤列表。 */
  readonly treeSteps: readonly types.StructuredTraceStep[];
  /** 单会话切片原始日志行列表。 */
  readonly lines: readonly string[];
}): TraceTreeNode[] {
  if (input.treeSteps.length > 0) return buildFromStructuredSteps(input.treeSteps);

  const parsedRoots = traceParser.parseTraceTimeline({ lines: input.lines });
  return parsedRoots.map((item) => convertParsedStep(item, 0));
}

/**
 * 递归判定节点分支是否需要默认展开（主干深度 <= 1 或子树含关键模板/报错则自动展开）。
 * @param node 当前树节点。
 * @param outMap 输出默认展开分支 ID 字典。
 * @returns 该节点或任意子孙是否含关键模板或错误标记。
 */
function collectMainlineBranchRecursive(node: TraceTreeNode, outMap: Record<string, true>): boolean {
  let hasHighlightDescendant = node.template !== undefined || node.isError;
  for (const child of node.children) {
    if (collectMainlineBranchRecursive(child, outMap)) {
      hasHighlightDescendant = true;
    }
  }
  if (node.children.length > 0 && (node.depth <= 1 || hasHighlightDescendant)) {
    outMap[node.id] = true;
  }
  return hasHighlightDescendant;
}

/**
 * 计算初始化默认展开的关键主干分支集合，确保开屏一目了然又不被细枝淹没。
 * 调用方：web/shared/SessionLogDrawer.tsx。
 * @param input 树根节点数组。
 * @returns 需要默认展开的子分支 ID 集合。
 */
export function collectDefaultExpandedBranchIds(input: {
  /** N 层调用树根节点列表。 */
  readonly roots: readonly TraceTreeNode[];
}): Record<string, true> {
  const expanded: Record<string, true> = {};
  for (const root of input.roots) {
    collectMainlineBranchRecursive(root, expanded);
  }
  return expanded;
}

/**
 * 统计整棵调用树的节点总数、最大深度与可折叠分支 ID 清单。
 * 调用方：web/shared/SessionLogDrawer.tsx。
 * @param input 树根节点列表。
 * @returns 节点统计与全部分支 ID 列表。
 */
export function computeTreeStats(input: {
  /** N 层调用树根节点列表。 */
  readonly roots: readonly TraceTreeNode[];
}): TraceTreeStats {
  let totalCount = 0;
  let maxDepth = 0;
  const branchIds: string[] = [];

  const walk = (node: TraceTreeNode): void => {
    totalCount += 1;
    if (node.depth > maxDepth) {
      maxDepth = node.depth;
    }
    if (node.children.length > 0) {
      branchIds.push(node.id);
    }
    for (const child of node.children) {
      walk(child);
    }
  };

  for (const root of input.roots) {
    walk(root);
  }
  return { totalCount, maxDepth, branchIds };
}

/**
 * 将 N 层 TraceTreeNode 拍平为兼容 TraceMatrixView 的两层 TraceStepNode（供仅存在 treeSteps 时兜底）。
 * 调用方：web/shared/SessionLogDrawer.tsx。
 * @param input 树根节点列表。
 * @returns 兼容矩阵视图的轨迹节点数组。
 */
export function convertTreeToMatrixNodes(input: {
  /** N 层调用树根节点列表。 */
  readonly roots: readonly TraceTreeNode[];
}): traceParser.TraceStepNode[] {
  const collectLeavesAndBranches = (node: TraceTreeNode): traceParser.TraceStepNode[] => {
    const out: traceParser.TraceStepNode[] = [];
    for (const child of node.children) {
      out.push({
        id: child.id,
        lineNo: 0,
        time: child.time,
        tag: child.tag,
        target: child.target,
        reason: child.reason,
        location: child.source,
        durationMs: child.durationText,
        handledEvent: child.handledEvent,
        detail: child.summary,
        payloadRef: child.payloadRef,
        isError: child.isError,
        raw: '',
        children: [],
      });
      const nested = collectLeavesAndBranches(child);
      for (const item of nested) {
        out.push(item);
      }
    }
    return out;
  };

  return input.roots.map((root, idx) => ({
    id: root.id,
    lineNo: idx + 1,
    time: root.time,
    tag: root.tag,
    target: root.target,
    reason: root.reason,
    location: root.source,
    durationMs: root.durationText,
    entryEndpoint: root.entryEndpoint,
    callChain: root.callChain,
    handledEvent: root.handledEvent,
    detail: root.summary,
    payloadRef: root.payloadRef,
    isError: root.isError,
    raw: '',
    children: collectLeavesAndBranches(root),
  }));
}
