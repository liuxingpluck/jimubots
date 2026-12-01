/**
 * JimuBots #266 调用栈分层文档视图纯状态计算库（apps/stack-doc/StackDocView.ts）：
 * 1. 纯函数计算展开/折叠（`expandDepth` 与手动 `overrides` 优先级）、关键词搜索（祖先保留）与推理步筛选；
 * 2. 提取链路级实时变量摘要与单卡片内联变量展示条目，让真实运行时变量直观看见；
 * 3. 校验本地导入 JSON 数据包（5 MiB 上限 + `schemaVersion === 1`），零 DOM 依赖供单测直接断言。
 */
import type {
  ParamDiffEntry,
  ParamDiffKind,
  RedactedJson,
  StackDocBootSummary,
  StackDocBundle,
  StackDocChain,
  StackDocNode,
  StackDocTurnSummary,
} from '../../src/types/StackDoc.ts';

/** 视图过滤配置（精简为层级展开 + 关键词搜索 + 步骤分段）。 */
export interface StackDocFilterOptions {
  readonly expandDepth: number;                              /** 全局层级展开深度（0 / 1 / 2 / 3 / Infinity） */
  readonly overrides: ReadonlyMap<string, boolean>;          /** 用户手动展开/折叠覆盖（优先级高于 expandDepth） */
  readonly searchQuery: string;                              /** 关键词搜索（symbol / file / docSummary / paramKey） */
  readonly stepFilter: string;                               /** 步骤过滤（'all' 或 'step#0' 等） */
}

/** 渲染列表中的单行可见节点元数据。 */
export interface VisibleStackRow {
  readonly node: StackDocNode;                               /** 节点完整数据 */
  readonly isExpanded: boolean;                              /** 当前是否处于展开态 */
  readonly hasVisibleChildren: boolean;                      /** 当前过滤下是否存在可见子节点 */
  readonly isMatchHighlight: boolean;                        /** 是否直接命中过滤条件或搜索关键词 */
  readonly ancestorIds: readonly string[];                   /** 按 depth=0..d-1 排列的祖先 ID 列表 */
}

/** `computeVisibleRows` 单对象入参（遵循 `#783`）。 */
export interface ComputeVisibleRowsInput {
  readonly chain: StackDocChain;                             /** 目标调用链 */
  readonly filter: StackDocFilterOptions;                    /** 展开与过滤条件 */
}

/** 顶部实时运行栏展示的关键变量键值项。 */
export interface LiveVariableChip {
  readonly key: string;                                      /** 变量名（如 botId / model / channel / durationMs） */
  readonly value: string;                                    /** 紧凑格式化后的变量值 */
}

/** 单条链路的实时捕获汇总统计。 */
export interface ChainRuntimeSummary {
  readonly capturedNodes: number;                            /** 拥有真实运行时捕获的节点数 */
  readonly errorNodes: number;                               /** 状态为 error / aborted 的节点数 */
  readonly totalDurationMs: number | null;                   /** 观测到的总耗时（ms）；无耗时返回 null */
  readonly variables: readonly LiveVariableChip[];           /** 提炼出的顶层关键实时变量列表 */
}

/** 单张卡片内联渲染的真实捕获变量条目。 */
export interface InlineVariableItem {
  readonly key: string;                                      /** 变量键名或路径 */
  readonly kind: ParamDiffKind | 'snapshot';                 /** 变化类型或快照静态值 */
  readonly before: string;                                   /** 变化前预览值（snapshot 时为空串） */
  readonly after: string;                                    /** 当前或变化后预览值 */
}

/** 本地导入 JSON 文件硬上限（5 MiB）。 */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

/** 顶部实时运行栏优先提取的顶层变量键顺序。 */
const SUMMARY_VAR_PRIORITY: readonly string[] = [
  'sessionId',
  'botId',
  'channel',
  'model',
  'workspace',
  'mode',
  'status',
  'state',
  'textLength',
  'replyLength',
  'steps',
  'toolCount',
  'pluginCount',
  'toWorker',
  'workerId',
];

/**
 * 判断值是否为非数组普通 JSON 对象。
 * @param val 脱敏 JSON 值。
 * @returns 普通键值字典返回 true。
 */
function isRedactedRecord(val: RedactedJson): val is { [key: string]: RedactedJson } {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 将脱敏 JSON 值格式化为适合卡片内联徽章展示的紧凑短文本。
 * @param val 脱敏 JSON 值。
 * @param maxLen 最大展示长度。
 * @returns 紧凑文本。
 */
export function formatCompactParamValue(val: RedactedJson, maxLen = 48): string {
  if (val === null) return 'null';
  if (typeof val === 'string') {
    if (val.length === 0) return '""';
    if (val.length > maxLen) return `"${val.slice(0, maxLen - 1)}…"`;

    return val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);

  const text = JSON.stringify(val);
  if (text.length <= maxLen) return text;

  return `${text.slice(0, maxLen - 1)}…`;
}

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
 * 判断节点是否为真实捕获或 AST+实测合流节点（排除 `not_observed` 未观测占位）。
 * @param node 目标节点。
 * @returns 具备真实运行时证据返回 true。
 */
export function isCapturedNode(node: StackDocNode): boolean {
  if (node.runtimeEvidence === null) return false;
  if (node.runtimeEvidence.status === 'not_observed') return false;

  return node.evidenceSource === 'runtime_captured' || node.evidenceSource === 'hybrid_merged';
}

/**
 * 统计单个节点捕获到的有效变量键数（取 `paramsAfter` / `paramsBefore` 顶层键与 `paramDiff` 的并集规模）。
 * @param node 目标节点。
 * @returns 捕获变量数量。
 */
export function countCapturedVariables(node: StackDocNode): number {
  const keys = new Set<string>();
  if (isRedactedRecord(node.paramsBefore)) {
    for (const k of Object.keys(node.paramsBefore)) {
      keys.add(k);
    }
  }
  if (isRedactedRecord(node.paramsAfter)) {
    for (const k of Object.keys(node.paramsAfter)) {
      keys.add(k);
    }
  }
  for (const entry of node.paramDiff) {
    keys.add(entry.path.replace(/^\//u, ''));
  }
  return keys.size;
}

/**
 * 从单个已捕获节点提取可直接内联展示的真实变量条目（变化项优先，辅以顶层关键快照值，上限 12 项）。
 * @param node 目标节点。
 * @returns 内联变量展示数组。
 */
export function extractNodeInlineVariables(node: StackDocNode): InlineVariableItem[] {
  const items: InlineVariableItem[] = [];
  const seenKeys = new Set<string>();

  for (const entry of node.paramDiff) {
    const cleanKey = entry.path.replace(/^\//u, '');
    if (cleanKey.length === 0 || seenKeys.has(cleanKey)) {
      continue;
    }
    seenKeys.add(cleanKey);
    if (entry.kind === 'redacted') {
      items.push({
        key: cleanKey,
        kind: 'redacted',
        before: '***REDACTED***',
        after: '***REDACTED***',
      });
    }
    if (entry.kind !== 'redacted') {
      items.push({
        key: cleanKey,
        kind: entry.kind,
        before: entry.kind === 'added' ? '' : formatCompactParamValue(entry.before, 36),
        after: entry.kind === 'removed' ? '' : formatCompactParamValue(entry.after, 36),
      });
    }
    if (items.length >= 12) return items;
  }

  let snapshotObj: { [key: string]: RedactedJson } | null = null;
  if (isRedactedRecord(node.paramsAfter)) {
    snapshotObj = node.paramsAfter;
  }
  if (snapshotObj === null && isRedactedRecord(node.paramsBefore)) {
    snapshotObj = node.paramsBefore;
  }

  if (snapshotObj !== null) {
    for (const [key, val] of Object.entries(snapshotObj)) {
      if (seenKeys.has(key)) {
        continue;
      }
      if (val === null || val === '') {
        continue;
      }
      seenKeys.add(key);
      items.push({
        key,
        kind: 'snapshot',
        before: '',
        after: formatCompactParamValue(val, 42),
      });
      if (items.length >= 12) return items;
    }
  }

  return items;
}

/**
 * 汇总当前调用链的真实运行时指标与顶层关键变量（供顶部 Live Runtime Panel 展示）。
 * @param chain 目标调用链。
 * @returns 实时捕获汇总对象。
 */
export function summarizeChainRuntime(chain: StackDocChain | undefined): ChainRuntimeSummary {
  if (chain === undefined) {
    return {
      capturedNodes: 0,
      errorNodes: 0,
      totalDurationMs: null,
      variables: [],
    };
  }

  let capturedNodes = 0;
  let errorNodes = 0;
  let maxDurationMs = -1;
  const collected = new Map<string, string>();

  if (chain.sessionId.trim().length > 0) {
    collected.set('sessionId', chain.sessionId.trim());
  }

  for (const node of chain.nodes) {
    if (!isCapturedNode(node)) {
      continue;
    }
    capturedNodes += 1;
    const ev = node.runtimeEvidence;
    if (ev !== null) {
      if (ev.status === 'error' || ev.status === 'aborted') {
        errorNodes += 1;
      }
      if (ev.durationMs !== null && Number.isFinite(ev.durationMs) && ev.durationMs > maxDurationMs) {
        maxDurationMs = ev.durationMs;
      }
    }

    const sources: RedactedJson[] = [node.paramsAfter, node.paramsBefore];
    for (const src of sources) {
      if (!isRedactedRecord(src)) {
        continue;
      }
      for (const key of SUMMARY_VAR_PRIORITY) {
        const rawVal = src[key];
        if (rawVal === undefined || rawVal === null || rawVal === '') {
          continue;
        }
        if (key === 'status' && rawVal === 'running' && collected.has('status')) {
          continue;
        }
        const existingVal = collected.get(key);
        const shouldReplace =
          existingVal === undefined
          || (key === 'status' && existingVal === 'running')
          || (key === 'channel' && existingVal === 'relay' && rawVal !== 'relay');
        if (shouldReplace) {
          collected.set(key, formatCompactParamValue(rawVal, 36));
        }
      }
    }
  }

  const variables: LiveVariableChip[] = [];
  for (const key of SUMMARY_VAR_PRIORITY) {
    const val = collected.get(key);
    if (val !== undefined && val.length > 0) {
      variables.push({ key, value: val });
    }
    if (variables.length >= 8) {
      break;
    }
  }
  if (maxDurationMs >= 0 && variables.length < 9) {
    const durText = maxDurationMs >= 1000 ? `${(maxDurationMs / 1000).toFixed(2)}s` : `${maxDurationMs.toFixed(1)}ms`;
    variables.push({ key: 'durationMs', value: durText });
  }

  return {
    capturedNodes,
    errorNodes,
    totalDurationMs: maxDurationMs >= 0 ? maxDurationMs : null,
    variables,
  };
}

/**
 * 判断单个节点是否直接命中关键词查询（覆盖 symbol / file / docSummary / eventName / paramDiff.path / 参数键）。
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
  if (isRedactedRecord(node.paramsAfter)) {
    for (const k of Object.keys(node.paramsAfter)) {
      if (k.toLowerCase().includes(lowerQuery)) return true;
    }
  }
  if (isRedactedRecord(node.paramsBefore)) {
    for (const k of Object.keys(node.paramsBefore)) {
      if (k.toLowerCase().includes(lowerQuery)) return true;
    }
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
 * - 搜索或步骤筛选命中节点时，其全部祖先链强制保持可见，保证路径完整；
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
    lowerQuery.length > 0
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

  if (!hasActiveFilter) {
    for (const node of chain.nodes) {
      keptIds.add(node.id);
    }
  }

  if (hasActiveFilter) {
    for (const node of chain.nodes) {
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

/** 右侧变量检视面板的表格行结构（完整展示进入前 → 离开后值）。 */
export interface InspectorVariableRow {
  readonly key: string;                                      /** 变量键名或路径 */
  readonly kind: ParamDiffKind | 'unchanged';                /** 差异类型（新增/变更/删除/脱敏/未变） */
  readonly before: string;                                   /** 进入前格式化文本 */
  readonly after: string;                                    /** 离开后格式化文本 */
  readonly isRedacted: boolean;                              /** 是否属于 SEC-02 脱敏项 */
  readonly truncated: boolean;                               /** 是否发生截断 */
}

/** 构造 `vscode://file/...` 跳转链接的单对象入参。 */
export interface BuildVsCodeFileUrlInput {
  readonly sourceRoot: string;                               /** 本机源码根路径（POSIX 或 Windows 格式） */
  readonly file: string;                                     /** 仓库相对文件路径 */
  readonly startLine: number;                                /** 1 基起始行号 */
}

/**
 * 构造一键在 VS Code 中打开目标源码与精确行号的 `vscode://file/` 协议链接。
 * @param input 源码根路径、仓库相对文件路径与起始行号。
 * @returns 完整 `vscode://file/...` 链接；缺失源码根或非真实文件时返回空串。
 */
export function buildVsCodeFileUrl(input: BuildVsCodeFileUrlInput): string {
  const cleanRoot = input.sourceRoot.trim().replaceAll('\\', '/').replace(/\/+$/u, '');
  const cleanFile = input.file.trim().replaceAll('\\', '/').replace(/^\/+/u, '');
  if (cleanRoot.length === 0 || cleanFile.length === 0 || cleanFile === '(runtime)') return '';
  if (cleanFile.includes('..')) return '';

  const safeLine = Number.isFinite(input.startLine) && input.startLine >= 1 ? Math.floor(input.startLine) : 1;
  const encodedRoot = encodeURI(cleanRoot);
  const encodedFile = encodeURI(cleanFile);
  return `vscode://file/${encodedRoot}/${encodedFile}:${String(safeLine)}`;
}

/**
 * 为右侧浮动变量检视面板提取节点的全部运行态变量对照行（变化项置顶，辅以全部未变快照键）。
 * @param node 目标调用栈节点。
 * @returns 结构化变量对照行数组。
 */
export function extractInspectorVariableRows(node: StackDocNode): InspectorVariableRow[] {
  const rows: InspectorVariableRow[] = [];
  const seenKeys = new Set<string>();

  for (const entry of node.paramDiff) {
    const cleanKey = entry.path.replace(/^\//u, '');
    if (cleanKey.length === 0 || seenKeys.has(cleanKey)) {
      continue;
    }
    seenKeys.add(cleanKey);
    if (entry.kind === 'redacted') {
      rows.push({
        key: cleanKey,
        kind: 'redacted',
        before: '***REDACTED***',
        after: '***REDACTED***',
        isRedacted: true,
        truncated: false,
      });
      continue;
    }
    rows.push({
      key: cleanKey,
      kind: entry.kind,
      before: entry.kind === 'added' ? '—' : formatCompactParamValue(entry.before, 140),
      after: entry.kind === 'removed' ? '—' : formatCompactParamValue(entry.after, 140),
      isRedacted: false,
      truncated: entry.truncated,
    });
  }

  const beforeObj = isRedactedRecord(node.paramsBefore) ? node.paramsBefore : null;
  const afterObj = isRedactedRecord(node.paramsAfter) ? node.paramsAfter : null;
  const allKeys = new Set<string>();
  if (afterObj !== null) {
    for (const k of Object.keys(afterObj)) {
      allKeys.add(k);
    }
  }
  if (beforeObj !== null) {
    for (const k of Object.keys(beforeObj)) {
      allKeys.add(k);
    }
  }

  for (const key of allKeys) {
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    const bVal = beforeObj !== null && Object.hasOwn(beforeObj, key) ? beforeObj[key] : undefined;
    const aVal = afterObj !== null && Object.hasOwn(afterObj, key) ? afterObj[key] : undefined;
    const isRedacted = bVal === '***REDACTED***' || aVal === '***REDACTED***';
    rows.push({
      key,
      kind: isRedacted ? 'redacted' : 'unchanged',
      before: bVal === undefined ? '—' : formatCompactParamValue(bVal, 140),
      after: aVal === undefined ? '—' : formatCompactParamValue(aVal, 140),
      isRedacted,
      truncated: false,
    });
  }

  return rows;
}

/**
 * 将渠道编码映射为简短可读中文名。
 * @param channel 渠道编码。
 * @returns 中文渠道标签。
 */
export function formatChannelLabel(channel: string): string {
  const lower = channel.trim().toLowerCase();
  if (lower === 'feishu') return '飞书';
  if (lower === 'web' || lower === 'http') return '网页';
  if (lower === 'peer') return '协作节点';
  if (lower === 'relay') return '中继';

  return '内核';
}

/**
 * 将毫秒耗时格式化为紧凑文本（`12ms` / `1.4s`）。
 * @param ms 耗时毫秒数。
 * @returns 紧凑耗时字符串；未知返回空串。
 */
export function formatDurationCompact(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  if (ms >= 10) return `${String(Math.round(ms))}ms`;

  return `${ms.toFixed(1)}ms`;
}

/**
 * 格式化 `HH:MM` 本地短时间。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns `HH:MM` 文本。
 */
function formatHmTime(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  return `${hh}:${mi}`;
}

/**
 * 格式化 `HH:MM:SS` 本地时间。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns `HH:MM:SS` 文本。
 */
function formatHmsTime(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${hh}:${mi}:${ss}`;
}

/**
 * 生成启动链路下拉选项标签：`本次启动 (02:45:12 · 14 插件)`。
 * @param bootSummary 本次启动摘要。
 * @returns 可读中文选项文案。
 */
export function formatBootOptionLabel(bootSummary: StackDocBootSummary | null | undefined): string {
  if (bootSummary === null || bootSummary === undefined) {
    return '本次启动（静态快照）';
  }
  const timeText = formatHmsTime(bootSummary.startedAtMs);
  const durText = formatDurationCompact(bootSummary.bootDurationMs);
  const durSuffix = durText.length > 0 ? ` · ${durText}` : '';
  return `本次启动 (${timeText} · ${String(bootSummary.pluginCount)} 插件${durSuffix})`;
}

/**
 * 生成对话链路下拉选项标签（按用户原话展示，绝不暴露丑陋内部会话 ID）：
 * 例如 `[#调试] 02:43 「#调试 查一下状态…」 · 飞书 (42ms)`。
 * @param turn 单轮用户消息摘要。
 * @returns 可读中文选项文案。
 */
export function formatTurnOptionLabel(turn: StackDocTurnSummary): string {
  const debugPrefix = turn.isDebug ? '[#调试] ' : '';
  const timeText = formatHmTime(turn.startedAtMs);
  const rawPreview = turn.userTextPreview.trim() || '（未捕获原文）';
  const shortPreview = rawPreview.length > 26 ? `${rawPreview.slice(0, 26)}…` : rawPreview;
  const channelText = formatChannelLabel(turn.channel);
  const durText = formatDurationCompact(turn.durationMs);
  const durPart = durText.length > 0 ? ` (${durText})` : '';
  return `${debugPrefix}${timeText} 「${shortPreview}」 · ${channelText}${durPart}`;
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
