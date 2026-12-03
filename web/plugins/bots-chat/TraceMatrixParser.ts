/**
 * 积木 AI 执行链路二维矩阵解析器（插件 × 逻辑步骤）：
 * 将时间轨迹节点树按阶段归并成逻辑步骤列，并按首次出现顺序组织插件行。
 */
import type * as traceParser from './TraceTimelineParser.ts';

/** 矩阵单元格内的单条插件动作描述。 */
export interface MatrixCellEntry {
  readonly id: string;                                  /** 唯一渲染键 */
  readonly tag: string;                                 /** 类别标签（ENTRY / CALL / EMIT / HANDLE / HTTP / READ） */
  readonly action: string;                              /** 关键动作摘要 */
  readonly reason: string;                              /** 中文业务说明 */
  readonly preview: string;                             /** 关键参数 / 返回值预览 */
  readonly callChain?: readonly string[];               /** 入站经过的函数调用链（仅 ENTRY 步骤） */
  readonly durationMs: string;                          /** 耗时文本 */
  readonly location: string;                            /** 相对 src/ 的源码文件与行号 */
  readonly payloadRef?: traceParser.TracePayloadRef;    /** 可选完整脱敏 JSON 快照引用 */
  readonly isError: boolean;                            /** 是否存在报错标记 */
}

/** 矩阵横轴逻辑步骤列描述。 */
export interface MatrixStepColumn {
  readonly key: string;                   /** 列唯一键 */
  readonly stepNo: number;                /** 逻辑步骤序号（1 起） */
  readonly title: string;                 /** 步骤中文名称 */
  readonly phase: string;                 /** 步骤阶段编码 */
  readonly totalDurationLabel: string;    /** 本步累计耗时标签 */
  readonly startTime: string;             /** 本步起始时钟 */
}

/** 完整的「插件 × 步骤」二维执行链路矩阵模型。 */
export interface TraceMatrixModel {
  readonly columns: readonly MatrixStepColumn[];                                                   /** 逻辑步骤列集合 */
  readonly plugins: readonly string[];                                                             /** 参与插件行顺序列表 */
  readonly cells: Readonly<Record<string, Readonly<Record<string, readonly MatrixCellEntry[]>>>>;  /** 二维单元格映射 */
}

const PHASE_TITLES: Readonly<Record<string, string>> = {
  ingress: '入口受理', prompt: '组装提示词', model: '调用模型',
  tool: '工具执行', persist: '持久化落盘',
};

/** 解析轨迹节点对应的触发插件名与展示动作摘要。 */
function parsePluginAndAction(node: traceParser.TraceStepNode): { readonly plugin: string; readonly action: string } {
  const { tag, target, location } = node;
  const clean = target.trim();
  const arrowIdx = clean.indexOf(' -> ');
  if ((tag === 'ENTRY' || tag === 'HTTP') && arrowIdx > 0) {
    return { plugin: clean.slice(arrowIdx + 4).trim(), action: clean.slice(0, arrowIdx).trim() };
  }
  if ((tag === 'CALL' || tag === 'READ' || tag === 'EMIT') && arrowIdx > 0) {
    return { plugin: clean.slice(0, arrowIdx).trim(), action: clean.slice(arrowIdx + 4).trim() };
  }
  const dotIdx = clean.indexOf('.');
  if (tag === 'HANDLE' && dotIdx > 0) {
    return { plugin: clean.slice(0, dotIdx).trim(), action: clean.slice(dotIdx + 1).trim() };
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

/** 解析耗时文本（如 "1.2ms"）为非负毫秒数。 */
function parseMs(text: string): number {
  if (!text.endsWith('ms')) return 0;

  const num = Number(text.slice(0, -2));
  if (Number.isFinite(num) && num >= 0) return num;

  return 0;
}

/** 判定逻辑步骤阶段归属与是否开启新步。 */
function classifyPhase(input: {
  readonly node: traceParser.TraceStepNode; readonly currentPhase: string; readonly hasBeforeModel: boolean;
}): { readonly phase: string; readonly forceNewStep: boolean } {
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

/** 将单条节点推入对应插件与步骤的矩阵格中。 */
function pushMatrixCell(input: {
  readonly node: traceParser.TraceStepNode;
  readonly stepKey: string;
  readonly plugins: string[];
  readonly seenPlugins: Set<string>;
  readonly cells: Record<string, Record<string, MatrixCellEntry[]>>;
}): void {
  const { plugin, action } = parsePluginAndAction(input.node);
  if (!input.seenPlugins.has(plugin)) { input.seenPlugins.add(plugin); input.plugins.push(plugin); }
  let rowMap = input.cells[plugin];
  if (rowMap === undefined) { rowMap = {}; input.cells[plugin] = rowMap; }
  let list = rowMap[input.stepKey];
  if (list === undefined) { list = []; rowMap[input.stepKey] = list; }
  list.push({
    id: input.node.id, tag: input.node.tag, action, reason: input.node.reason, preview: input.node.detail,
    callChain: input.node.callChain, durationMs: input.node.durationMs, location: input.node.location,
    payloadRef: input.node.payloadRef, isError: input.node.isError,
  });
}

/**
 * 将时间轨迹节点树解析为「插件 × 逻辑步骤」二维链路矩阵数据。
 * @param input 顶层轨迹节点数组。
 * @returns 可直接渲染的二维矩阵模型。
 */
export function buildTraceMatrix(input: { readonly nodes: readonly traceParser.TraceStepNode[] }): TraceMatrixModel {
  const plugins: string[] = [];
  const seenPlugins = new Set<string>();
  const cells: Record<string, Record<string, MatrixCellEntry[]>> = {};
  const buckets: Array<{
    readonly key: string; readonly phase: string;
    startTime: string; totalMs: number; hasBeforeModel: boolean;
  }> = [];
  for (const topNode of input.nodes) {
    const prev = buckets[buckets.length - 1];
    let currentPhase = '';
    let hasBeforeModel = false;
    if (prev !== undefined) { currentPhase = prev.phase; hasBeforeModel = prev.hasBeforeModel; }
    const classified = classifyPhase({ node: topNode, currentPhase, hasBeforeModel });
    let bucket = prev;
    if (bucket === undefined || classified.phase !== currentPhase || classified.forceNewStep) {
      const bucketIdx = buckets.length;
      bucket = {
        key: `step-${String(bucketIdx)}`, phase: classified.phase,
        startTime: topNode.time, totalMs: 0, hasBeforeModel: false,
      };
      buckets.push(bucket);
    }
    if (topNode.target.includes('session/before-model')) { bucket.hasBeforeModel = true; }
    if (bucket.startTime.length === 0 && topNode.time.length > 0) { bucket.startTime = topNode.time; }
    pushMatrixCell({ node: topNode, stepKey: bucket.key, plugins, seenPlugins, cells });
    const topMs = parseMs(topNode.durationMs);
    if (topMs > 0) { bucket.totalMs += topMs; }
    let childMs = 0;
    for (const child of topNode.children) {
      pushMatrixCell({ node: child, stepKey: bucket.key, plugins, seenPlugins, cells });
      childMs += parseMs(child.durationMs);
    }
    if (topMs === 0 && childMs > 0) { bucket.totalMs += childMs; }
  }
  let nextStepNo = 1;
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
    if (matched !== undefined) { title = matched; }
    let totalDurationLabel = '';
    if (item.totalMs > 0 && item.totalMs < 10) { totalDurationLabel = `${item.totalMs.toFixed(1)}ms`; }
    if (item.totalMs >= 10 && item.totalMs < 1000) { totalDurationLabel = `${String(Math.round(item.totalMs))}ms`; }
    if (item.totalMs >= 1000) { totalDurationLabel = `${(item.totalMs / 1000).toFixed(2)}s`; }
    const { key, phase, startTime } = item;
    return { key, stepNo, title, phase, totalDurationLabel, startTime };
  });
  return { columns, plugins, cells };
}
