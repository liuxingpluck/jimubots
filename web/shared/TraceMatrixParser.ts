/**
 * 积木 AI 执行链路二维矩阵解析器（插件 × 逻辑步骤，归位 web/shared/）：
 * 1. 将时间轨迹节点树按 5 大执行阶段归并成逻辑步骤列，并按首次出现顺序组织参与插件行；
 * 2. 透传 [HANDLE] 响应的事件标识与非 void 返回值/落库摘要，供矩阵卡片直观展示「谁响应了谁、干了什么」；
 * 3. 调用方：web/shared/TraceMatrixView.tsx。
 */
import type * as traceParser from './TraceTimelineParser.ts';

/** 矩阵单元格内的单条插件动作描述。 */
export interface MatrixCellEntry {
  /** 唯一渲染键。 */
  readonly id: string;
  /** 类别标签（ENTRY / CALL / EMIT / HANDLE / HTTP / READ）。 */
  readonly tag: string;
  /** 关键动作摘要。 */
  readonly action: string;
  /** [HANDLE] 响应的事件标识（如 session/call-model）。 */
  readonly handledEvent?: string;
  /** 中文业务说明。 */
  readonly reason: string;
  /** 关键参数、返回值或落库摘要预览。 */
  readonly preview: string;
  /** 入站经过的函数调用链（仅 ENTRY 步骤）。 */
  readonly callChain?: readonly string[];
  /** 耗时文本。 */
  readonly durationMs: string;
  /** 相对 src/ 的源码文件与行号。 */
  readonly location: string;
  /** 可选完整脱敏 JSON 快照引用。 */
  readonly payloadRef?: traceParser.TracePayloadRef;
  /** 是否存在报错标记。 */
  readonly isError: boolean;
}

/** 矩阵横轴逻辑步骤列描述。 */
export interface MatrixStepColumn {
  /** 列唯一键。 */
  readonly key: string;
  /** 逻辑步骤序号（0 为入口受理，1 起为执行步骤）。 */
  readonly stepNo: number;
  /** 步骤中文名称。 */
  readonly title: string;
  /** 步骤阶段编码。 */
  readonly phase: string;
  /** 本步累计耗时标签。 */
  readonly totalDurationLabel: string;
  /** 本步起始时钟。 */
  readonly startTime: string;
}

/** 完整的「插件 × 步骤」二维执行链路矩阵模型。 */
export interface TraceMatrixModel {
  /** 逻辑步骤列集合。 */
  readonly columns: readonly MatrixStepColumn[];
  /** 参与插件行顺序列表。 */
  readonly plugins: readonly string[];
  /** 二维单元格映射（插件名 -> 步骤键 -> 动作条目列表）。 */
  readonly cells: Readonly<Record<string, Readonly<Record<string, readonly MatrixCellEntry[]>>>>;
}

/** 逻辑执行阶段编码到中文列标题查表。 */
const PHASE_TITLES: Readonly<Record<string, string>> = {
  ingress: '入口受理',
  prompt: '组装提示词',
  model: '调用模型',
  tool: '工具执行',
  persist: '持久化落盘',
};

/**
 * 解析轨迹节点对应的触发插件名与展示动作摘要（内部辅助）。
 * @param node 单个时间轨迹节点。
 * @returns 插件名称与动作摘要对象。
 */
function parsePluginAndAction(node: traceParser.TraceStepNode): {
  /** 归属插件名称。 */
  readonly plugin: string;
  /** 提炼后的动作摘要文本。 */
  readonly action: string;
} {
  const { tag, target, location } = node;
  const clean = target.trim();
  const arrowIdx = clean.indexOf(' -> ');

  if ((tag === 'ENTRY' || tag === 'HTTP') && arrowIdx > 0) {
    return {
      plugin: clean.slice(arrowIdx + 4).trim(),
      action: clean.slice(0, arrowIdx).trim(),
    };
  }
  if ((tag === 'CALL' || tag === 'READ' || tag === 'EMIT') && arrowIdx > 0) {
    return {
      plugin: clean.slice(0, arrowIdx).trim(),
      action: clean.slice(arrowIdx + 4).trim(),
    };
  }

  const dotIdx = clean.indexOf('.');
  if (tag === 'HANDLE' && dotIdx > 0) {
    return {
      plugin: clean.slice(0, dotIdx).trim(),
      action: clean.slice(dotIdx + 1).trim(),
    };
  }
  if (location.startsWith('plugins/')) {
    const rest = location.slice('plugins/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0) return { plugin: rest.slice(0, slashIdx), action: clean };
  }
  if (location.startsWith('Sessions.js')) return { plugin: 'sessions', action: clean };
  if (location.startsWith('Tools.js')) return { plugin: 'tools', action: clean };
  if (location.startsWith('Resources.js')) return { plugin: 'resources', action: clean };

  return { plugin: 'core', action: clean };
}

/**
 * 解析耗时文本（如 "1.2ms"）为非负毫秒数。
 * @param text 原始耗时文本。
 * @returns 非负毫秒数值。
 */
function parseMs(text: string): number {
  if (!text.endsWith('ms')) return 0;

  const num = Number(text.slice(0, -2));
  if (Number.isFinite(num) && num >= 0) return num;

  return 0;
}

/**
 * 判定单个顶层轨迹节点的逻辑阶段归属与是否需要开启新步骤列。
 * @param input 当前节点、上一列阶段编码与是否已出现 before-model 标记。
 * @returns 阶段编码与是否强制开新列标记。
 */
function classifyPhase(input: {
  /** 当前顶层轨迹节点。 */
  readonly node: traceParser.TraceStepNode;
  /** 上一逻辑步骤列的阶段编码。 */
  readonly currentPhase: string;
  /** 上一阶段是否已包含 before-model 事件。 */
  readonly hasBeforeModel: boolean;
}): {
  /** 归一化后的阶段编码。 */
  readonly phase: string;
  /** 是否强制切分新逻辑步骤列。 */
  readonly forceNewStep: boolean;
} {
  const target = input.node.target;
  if (
    input.node.tag === 'ENTRY'
    || input.node.tag === 'HTTP'
    || target.includes('bots.receiveMessage')
    || target.includes('sessions.create')
  ) {
    return { phase: 'ingress', forceNewStep: false };
  }
  if (target.includes('tools.listForKind')) {
    return { phase: 'prompt', forceNewStep: input.currentPhase === 'prompt' && input.hasBeforeModel };
  }
  if (target.includes('session/before-model')) return { phase: 'prompt', forceNewStep: false };

  if (target.includes('session/call-model') || target.includes('session/after-model')) {
    return { phase: 'model', forceNewStep: false };
  }
  if (target.includes('tools.execute') || target.includes('before-tool') || target.includes('after-tool')) {
    return { phase: 'tool', forceNewStep: false };
  }
  if (target.includes('session/new-message') || target.includes('session/change') || target.includes('sessionStore.')) {
    return { phase: 'persist', forceNewStep: false };
  }
  if (input.currentPhase.length > 0) return { phase: input.currentPhase, forceNewStep: false };

  return { phase: 'other', forceNewStep: false };
}

/**
 * 将单条轨迹节点推入对应「插件行 × 步骤列」的矩阵单元格。
 * @param input 目标节点、步骤列键、插件列表与二维单元格字典。
 * @returns 无返回值。
 */
function pushMatrixCell(input: {
  /** 待推入矩阵单元格的轨迹节点。 */
  readonly node: traceParser.TraceStepNode;
  /** 目标逻辑步骤列键。 */
  readonly stepKey: string;
  /** 参与插件顺序数组。 */
  readonly plugins: string[];
  /** 已登记插件去重集合。 */
  readonly seenPlugins: Set<string>;
  /** 二维单元格写入目标字典。 */
  readonly cells: Record<string, Record<string, MatrixCellEntry[]>>;
}): void {
  const { plugin, action } = parsePluginAndAction(input.node);
  if (!input.seenPlugins.has(plugin)) {
    input.seenPlugins.add(plugin);
    input.plugins.push(plugin);
  }

  let rowMap = input.cells[plugin];
  if (rowMap === undefined) {
    rowMap = {};
    input.cells[plugin] = rowMap;
  }

  let list = rowMap[input.stepKey];
  if (list === undefined) {
    list = [];
    rowMap[input.stepKey] = list;
  }

  list.push({
    id: input.node.id,
    tag: input.node.tag,
    action,
    handledEvent: input.node.handledEvent,
    reason: input.node.reason,
    preview: input.node.detail,
    callChain: input.node.callChain,
    durationMs: input.node.durationMs,
    location: input.node.location,
    payloadRef: input.node.payloadRef,
    isError: input.node.isError,
  });
}

/**
 * 将时间轨迹节点树解析为「插件 × 逻辑步骤」二维链路矩阵数据。
 * 调用方：web/shared/TraceMatrixView.tsx。
 * @param input 顶层轨迹节点数组。
 * @returns 可直接渲染的二维矩阵模型。
 */
export function buildTraceMatrix(input: {
  /** 解析后的顶层轨迹节点数组。 */
  readonly nodes: readonly traceParser.TraceStepNode[];
}): TraceMatrixModel {

  //==========================================================
  //  1. 初始化插件顺序列表、单元格映射与阶段步骤桶
  //==========================================================
  /** 按首次出现先后排序的参与插件行名列表。 */
  const plugins: string[] = [];
  /** 已登记插件名称去重集合。 */
  const seenPlugins = new Set<string>();
  /** 二维矩阵单元格内容字典（plugin -> stepKey -> entries）。 */
  const cells: Record<string, Record<string, MatrixCellEntry[]>> = {};
  const buckets: Array<{
    readonly key: string;
    readonly phase: string;
    startTime: string;
    totalMs: number;
    hasBeforeModel: boolean;
  }> = [];

  //==========================================================
  //  2. 遍历顶层节点及其精准归属的 [HANDLE] 子节点，归并到逻辑步骤桶
  //==========================================================
  for (const topNode of input.nodes) {
    const prev = buckets[buckets.length - 1];
    let currentPhase = '';
    let hasBeforeModel = false;
    if (prev !== undefined) {
      currentPhase = prev.phase;
      hasBeforeModel = prev.hasBeforeModel;
    }

    const classified = classifyPhase({ node: topNode, currentPhase, hasBeforeModel });
    let bucket = prev;
    if (bucket === undefined || classified.phase !== currentPhase || classified.forceNewStep) {
      const bucketIdx = buckets.length;
      bucket = {
        key: `step-${String(bucketIdx)}`,
        phase: classified.phase,
        startTime: topNode.time,
        totalMs: 0,
        hasBeforeModel: false,
      };
      buckets.push(bucket);
    }

    if (topNode.target.includes('session/before-model')) {
      bucket.hasBeforeModel = true;
    }
    if (bucket.startTime.length === 0 && topNode.time.length > 0) {
      bucket.startTime = topNode.time;
    }

    pushMatrixCell({ node: topNode, stepKey: bucket.key, plugins, seenPlugins, cells });
    const topMs = parseMs(topNode.durationMs);
    if (topMs > 0) {
      bucket.totalMs += topMs;
    }

    let childMs = 0;
    for (const child of topNode.children) {
      pushMatrixCell({ node: child, stepKey: bucket.key, plugins, seenPlugins, cells });
      childMs += parseMs(child.durationMs);
    }
    if (topMs === 0 && childMs > 0) {
      bucket.totalMs += childMs;
    }
  }

  //==========================================================
  //  3. 生成步骤序号、中文标题与格式化累计耗时列头
  //==========================================================
  /** 常规逻辑步骤自增序号（1 起）。 */
  let nextStepNo = 1;
  /** 是否已分配第 0 步入口受理列。 */
  let usedStepZero = false;
  const columns: MatrixStepColumn[] = buckets.map((item) => {
    let stepNo = nextStepNo;
    if (item.phase === 'ingress' && !usedStepZero) {
      stepNo = 0;
      usedStepZero = true;
    }
    if (stepNo === nextStepNo) {
      nextStepNo += 1;
    }

    let title = '执行步骤';
    const matched = PHASE_TITLES[item.phase];
    if (matched !== undefined) {
      title = matched;
    }

    let totalDurationLabel = '';
    if (item.totalMs > 0 && item.totalMs < 10) {
      totalDurationLabel = `${item.totalMs.toFixed(1)}ms`;
    }
    if (item.totalMs >= 10 && item.totalMs < 1000) {
      totalDurationLabel = `${String(Math.round(item.totalMs))}ms`;
    }
    if (item.totalMs >= 1000) {
      totalDurationLabel = `${(item.totalMs / 1000).toFixed(2)}s`;
    }

    return {
      key: item.key,
      stepNo,
      title,
      phase: item.phase,
      totalDurationLabel,
      startTime: item.startTime,
    };
  });

  return { columns, plugins, cells };
}
