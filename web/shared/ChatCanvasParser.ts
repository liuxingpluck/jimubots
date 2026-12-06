/**
 * 积木 AI 聊天内嵌交互画布协议解析与文本度量模块（ChatCanvasParser，归属 web/shared/）：
 * 1. 安全解析并规范化 Markdown 围栏代码块（jimu-canvas / mindmap / flowchart）中的 JSON，永不抛错；
 * 2. 提供中英文兼容视觉字宽估算与自动折行盒子尺寸计算工具，防节点文字溢出或重叠；
 * 3. 调用方：web/shared/MarkdownBody.tsx、web/shared/ChatCanvasLayout.ts、
 *           web/shared/ChatCanvasFlowLayout.ts、web/shared/ChatCanvasCard.tsx。
 */
import type * as canvasTypes from '../types/CanvasTypes.ts';

/** 支持自动升级为聊天交互画布的 Markdown 代码块语言标识集合。 */
export const CANVAS_CODE_LANGUAGES: ReadonlySet<string> = new Set(['jimu-canvas', 'mindmap', 'flowchart']);

/** 思维导图最大递归解析深度上限（防止异常嵌套导致栈溢出）。 */
const MAX_MINDMAP_DEPTH = 24;

/** 思维导图单张画布最大允许解析节点数。 */
const MAX_MINDMAP_NODES = 240;

/** 流程图单张画布最大允许解析节点数。 */
const MAX_FLOW_NODES = 160;

/** 允许识别的流程图合法节点语义集合。 */
const VALID_FLOW_KINDS: ReadonlySet<string> = new Set(['start', 'decision', 'step', 'end']);

/**
 * 判断未知值是否为非数组普通对象字典。
 * @param value 待判断未知值。
 * @returns 是普通键值对象返回 true。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;

  return true;
}

/**
 * 从对象中按候选键名顺序提取首个非空裁剪字符串（兼容数字自动转字符串）。
 * @param input 目标对象与候选属性名列表。
 * @returns 命中的非空字符串，未命中返回空串。
 */
function readNonEmptyString(input: {
  /** 待读取的键值对象。 */
  readonly record: Record<string, unknown>;
  /** 按优先级排列的候选键名数组。 */
  readonly keys: readonly string[];
}): string {
  for (const key of input.keys) {
    const raw = input.record[key];
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  }
  return '';
}

/**
 * 判断 Markdown 围栏代码块语言标识是否属于内嵌交互画布协议。
 * 调用方：web/shared/MarkdownBody.tsx。
 * @param input 包含代码块语言名称的对象。
 * @returns 命中 jimu-canvas / mindmap / flowchart 返回 true。
 */
export function isChatCanvasLanguage(input: {
  /** 围栏代码块提取到的语言名称。 */
  readonly lang: string;
}): boolean {
  const normalized = input.lang.trim().toLowerCase();
  return CANVAS_CODE_LANGUAGES.has(normalized);
}

/**
 * 估算单个字符的视觉宽度单位（全角汉字/标点记 1.0，大写字母 0.66，其余半角 0.56）。
 * @param char 单个 Unicode 字符。
 * @returns 相对全角字宽的视觉宽度系数。
 */
function measureCharUnits(char: string): number {
  const code = char.codePointAt(0);
  if (code === undefined) return 0.56;
  if (code > 0x2e80) return 1.0;
  if (code >= 65 && code <= 90) return 0.66;

  return 0.56;
}

/**
 * 计算单行字符串的视觉宽度单位总和。
 * 调用方：web/shared/ChatCanvasFlowLayout.ts、本模块折行工具。
 * @param input 包含单行文本的对象。
 * @returns 视觉宽度单位总和。
 */
export function measureLineUnits(input: {
  /** 待估算视觉宽度的单行文本。 */
  readonly text: string;
}): number {
  let total = 0;
  for (const ch of input.text) {
    total += measureCharUnits(ch);
  }
  return total;
}

/**
 * 按最大视觉行宽对节点文案进行中英文兼容折行，超出行数上限时末尾追加省略号防止溢出。
 * @param input 原始文案、单行最大宽度单位及最大行数。
 * @returns 折行后的行数组与最宽单行视觉单位。
 */
function wrapCanvasText(input: {
  /** 待折行的原始节点文案。 */
  readonly text: string;
  /** 每行允许的最大全角等效宽度单位。 */
  readonly maxUnitsPerLine: number;
  /** 允许的最大行数。 */
  readonly maxLines: number;
}): {
  /** 折行完成后的多行文本数组。 */
  readonly lines: readonly string[];
  /** 所有行中最宽一行的视觉宽度单位。 */
  readonly maxLineUnits: number;
} {

  //==========================================================
  //  1. 按显式换行切分段落并逐字符测宽完成自动折行
  //==========================================================
  const paragraphs = input.text.replace(/\r\n/gu, '\n').split('\n');
  /** 累积折行结果列表。 */
  const lines: string[] = [];
  /** 是否因超出最大行数而发生截断。 */
  let truncated = false;

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (lines.length >= input.maxLines) {
      truncated = true;
      break;
    }

    let currentLine = '';
    let currentUnits = 0;
    for (const ch of trimmed) {
      const chUnits = measureCharUnits(ch);
      if (currentLine.length > 0 && currentUnits + chUnits > input.maxUnitsPerLine) {
        if (lines.length + 1 >= input.maxLines) {
          truncated = true;
          break;
        }
        lines.push(currentLine);
        currentLine = ch;
        currentUnits = chUnits;
        continue;
      }
      currentLine += ch;
      currentUnits += chUnits;
    }
    if (currentLine.length > 0 && lines.length < input.maxLines) {
      lines.push(currentLine);
    }
    if (truncated) {
      break;
    }
  }

  //==========================================================
  //  2. 兜底空行、截断末尾追加省略号并统计最宽行视觉单位
  //==========================================================
  if (lines.length === 0) {
    lines.push('未命名');
  }
  if (truncated) {
    const lastIdx = lines.length - 1;
    const lastText = lines[lastIdx];
    if (lastText !== undefined) {
      const chars = Array.from(lastText);
      const clipped = chars.slice(0, Math.max(1, chars.length - 1)).join('');
      lines[lastIdx] = `${clipped}…`;
    }
  }

  let maxLineUnits = 0;
  for (const line of lines) {
    const units = measureLineUnits({ text: line });
    if (units > maxLineUnits) {
      maxLineUnits = units;
    }
  }
  return { lines, maxLineUnits };
}

/**
 * 依据文案折行结果与排版参数计算节点精确包围盒宽高。
 * 调用方：web/shared/ChatCanvasLayout.ts、web/shared/ChatCanvasFlowLayout.ts。
 * @param input 节点文案与字号/边距配置。
 * @returns 折行文本数组与最终宽高。
 */
export function measureNodeBox(input: {
  /** 节点展示文案。 */
  readonly label: string;
  /** 字号、行高与边距度量配置。 */
  readonly cfg: canvasTypes.NodeTextMeasureConfig;
}): {
  /** 折行后的文本行列表。 */
  readonly lines: readonly string[];
  /** 计算得到的像素宽度。 */
  readonly width: number;
  /** 计算得到的像素高度。 */
  readonly height: number;
} {
  const wrapped = wrapCanvasText({
    text: input.label,
    maxUnitsPerLine: input.cfg.maxUnitsPerLine,
    maxLines: input.cfg.maxLines,
  });
  const textPixelWidth = Math.ceil(wrapped.maxLineUnits * input.cfg.fontSize * 1.04);
  const rawWidth = textPixelWidth + input.cfg.padX * 2;
  const width = Math.max(input.cfg.minWidth, Math.min(input.cfg.maxWidth, rawWidth));
  const height = wrapped.lines.length * input.cfg.lineHeight + input.cfg.padY * 2;
  return { lines: wrapped.lines, width, height };
}

/**
 * 递归解析并规范化思维导图树节点（带深度与节点总数保护防异常 JSON 拖垮渲染）。
 * @param input 原始未知树节点、层级深度、分支编号与共享计数器。
 * @returns 规范化后的思维导图节点或 undefined（结构不合法时）。
 */
function normalizeMindmapNode(input: {
  /** 原始未知 JSON 节点。 */
  readonly raw: unknown;
  /** 当前递归树深（根节点为 0）。 */
  readonly depth: number;
  /** 当前归属一级分支索引（根节点为 -1）。 */
  readonly branchIndex: number;
  /** 跨递归共享的节点分配计数状态。 */
  readonly counter: {
    /** 已分配节点总数。 */
    count: number;
  };
}): canvasTypes.MindmapNodeSpec | undefined {

  //==========================================================
  //  1. 校验递归深度与节点总数上限并提取有效节点标题
  //==========================================================
  if (!isPlainRecord(input.raw)) return undefined;
  if (input.depth > MAX_MINDMAP_DEPTH || input.counter.count >= MAX_MINDMAP_NODES) return undefined;

  const label = readNonEmptyString({ record: input.raw, keys: ['label', 'text', 'title', 'name'] });
  if (label.length === 0) return undefined;

  //==========================================================
  //  2. 分配唯一节点序号并递归规范化全部下级分支节点
  //==========================================================
  input.counter.count += 1;
  const nodeId = `mm-${String(input.counter.count)}`;
  const children: canvasTypes.MindmapNodeSpec[] = [];
  const rawChildren = input.raw.children;
  if (Array.isArray(rawChildren)) {
    const childList = rawChildren as readonly unknown[];
    for (let idx = 0; idx < childList.length; idx += 1) {
      let nextBranchIndex = input.branchIndex;
      if (input.depth === 0) {
        nextBranchIndex = idx;
      }
      const normalizedChild = normalizeMindmapNode({
        raw: childList[idx],
        depth: input.depth + 1,
        branchIndex: nextBranchIndex,
        counter: input.counter,
      });
      if (normalizedChild !== undefined) {
        children.push(normalizedChild);
      }
    }
  }

  return {
    id: nodeId,
    label,
    depth: input.depth,
    branchIndex: input.branchIndex,
    children,
  };
}

/**
 * 校验并解析流程图协议体（nodes + edges），缺失 kind 默认回退 step 并自动过滤悬空连线。
 * @param input 顶层 JSON 对象。
 * @returns 流程图解析结果（成功或带中文原因的失败对象）。
 */
function parseFlowchartRecord(input: {
  /** 已解析的顶层 JSON 键值对象。 */
  readonly record: Record<string, unknown>;
}): canvasTypes.ChatCanvasParseResult {

  //==========================================================
  //  1. 校验并收集去重后的合法流程图节点清单
  //==========================================================
  const rawNodes = input.record.nodes;
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    return { ok: false, reason: '流程图缺少非空 nodes 节点数组' };
  }

  const rawNodeList = rawNodes as readonly unknown[];
  /** 去重后的合法流程图节点列表。 */
  const nodes: canvasTypes.FlowchartNodeSpec[] = [];
  /** 已收录节点 ID 集合（用于去重与连线端点合法性校验）。 */
  const nodeIdSet = new Set<string>();

  for (let idx = 0; idx < rawNodeList.length && nodes.length < MAX_FLOW_NODES; idx += 1) {
    const item: unknown = rawNodeList[idx];
    if (!isPlainRecord(item)) {
      continue;
    }
    const id = readNonEmptyString({ record: item, keys: ['id'] });
    const label = readNonEmptyString({ record: item, keys: ['label', 'text', 'title', 'name'] });
    if (id.length === 0 || label.length === 0 || nodeIdSet.has(id)) {
      continue;
    }
    let kind: canvasTypes.FlowNodeKind = 'step';
    if (typeof item.kind === 'string' && VALID_FLOW_KINDS.has(item.kind.trim().toLowerCase())) {
      kind = item.kind.trim().toLowerCase() as canvasTypes.FlowNodeKind;
    }
    nodeIdSet.add(id);
    nodes.push({ id, label, kind });
  }

  if (nodes.length === 0) return { ok: false, reason: '流程图 nodes 中未找到有效 id 与 label' };

  //==========================================================
  //  2. 解析有效有向连线、过滤悬空边并补全画布默认标题
  //==========================================================
  /** 校验通过的有向连线列表。 */
  const edges: canvasTypes.FlowchartEdgeSpec[] = [];
  const rawEdges = input.record.edges;
  if (Array.isArray(rawEdges)) {
    const rawEdgeList = rawEdges as readonly unknown[];
    for (const rawEdge of rawEdgeList) {
      if (!isPlainRecord(rawEdge)) {
        continue;
      }
      const from = readNonEmptyString({ record: rawEdge, keys: ['from', 'source'] });
      const to = readNonEmptyString({ record: rawEdge, keys: ['to', 'target'] });
      if (from.length === 0 || to.length === 0 || !nodeIdSet.has(from) || !nodeIdSet.has(to)) {
        continue;
      }
      const label = readNonEmptyString({ record: rawEdge, keys: ['label', 'text'] });
      edges.push({ from, to, label });
    }
  }

  let title = readNonEmptyString({ record: input.record, keys: ['title', 'name'] });
  if (title.length === 0) {
    title = '流程图';
  }

  return {
    ok: true,
    spec: {
      type: 'flowchart',
      title,
      nodes,
      edges,
    },
  };
}

/**
 * 解析并校验围栏代码块中的交互画布 JSON 协议（永不抛错，失败时返回温和中文说明）。
 * 调用方：web/shared/ChatCanvasCard.tsx。
 * @param input 代码块原始字符串与围栏语言标识。
 * @returns 结构化解析结果（成功携带 spec，失败携带中文原因）。
 */
export function parseChatCanvasSpec(input: {
  /** 围栏代码块内的原始文本。 */
  readonly rawCode: string;
  /** 代码块语言标识（jimu-canvas / mindmap / flowchart）。 */
  readonly lang: string;
}): canvasTypes.ChatCanvasParseResult {

  //==========================================================
  //  1. 清理首尾空白并安全执行 JSON 解析
  //==========================================================
  const trimmed = input.rawCode.trim();
  if (trimmed.length === 0) return { ok: false, reason: '代码块内容为空' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: 'JSON 语法格式不合法（可能缺少引号、括号或包含尾逗号）' };
  }
  if (!isPlainRecord(parsed)) return { ok: false, reason: '画布协议顶层必须是 JSON 对象' };

  //==========================================================
  //  2. 结合显式 type 字段、围栏语言标识与结构特征判定图形类别
  //==========================================================
  const rawLang = input.lang.trim().toLowerCase();
  const explicitType = readNonEmptyString({ record: parsed, keys: ['type'] }).toLowerCase();
  /** 最终判定出的画布图形类型。 */
  let resolvedKind: canvasTypes.ChatCanvasKind | '' = '';
  if (explicitType === 'mindmap' || explicitType === 'flowchart') {
    resolvedKind = explicitType;
  }
  if (resolvedKind.length === 0 && (rawLang === 'mindmap' || rawLang === 'flowchart')) {
    resolvedKind = rawLang;
  }
  if (resolvedKind.length === 0 && isPlainRecord(parsed.root)) {
    resolvedKind = 'mindmap';
  }
  if (resolvedKind.length === 0 && Array.isArray(parsed.nodes)) {
    resolvedKind = 'flowchart';
  }

  //==========================================================
  //  3. 分派至思维导图或流程图专项校验与归一化构造
  //==========================================================
  if (resolvedKind === 'flowchart') return parseFlowchartRecord({ record: parsed });

  if (resolvedKind !== 'mindmap') {
    return { ok: false, reason: '无法识别画布类型，请声明 type 为 mindmap 或 flowchart' };
  }

  /** 允许优先读取 root 对象，若语言显式为 mindmap 且顶层直接写了 label 则温和兼容。 */
  let rawRoot: unknown = parsed.root;
  if (!isPlainRecord(rawRoot) && rawLang === 'mindmap' && typeof parsed.label === 'string') {
    rawRoot = parsed;
  }
  const counter = { count: 0 };
  const root = normalizeMindmapNode({ raw: rawRoot, depth: 0, branchIndex: -1, counter });
  if (root === undefined) return { ok: false, reason: '思维导图缺少有效的 root.label 根节点定义' };

  let title = readNonEmptyString({ record: parsed, keys: ['title', 'name'] });
  if (title.length === 0) {
    title = root.label;
  }
  return {
    ok: true,
    spec: {
      type: 'mindmap',
      title,
      root,
    },
  };
}
