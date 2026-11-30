/**
 * JimuBots 核心骨架竖图（SkeletonSpine）纯布局与高亮图谱构建引擎：
 * - 基于 web/SkeletonSpineGenerated.ts 静态扫描快照，零漂移构建三栏竖向架构图；
 * - 每个核心文件大框内所有函数严格按源码 startLine 自上而下升序排列；
 * - 显式绘制 Main.ts 执行顺序编号箭头、骨架内部调用边、跨文件挂载边与 9 大事件连线；
 * - 支持三档视角筛选（全景三栏 / 仅启动主线 / 仅对话四关口）与 9 事件聚焦高亮。
 */
import * as xyflow from '@xyflow/react';
import * as generated from './SkeletonSpineGenerated.ts';

/** 骨架竖图视角筛选枚举。 */
export type SkeletonSpineScope = 'all' | 'boot' | 'session';

/** 节点边界矩形（绝对坐标，用于布局防重叠测试校验）。 */
export interface NodeBoundingBox {
  readonly id: string;
  readonly parentId?: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 文件大框自定义节点数据载荷。 */
export interface FileGroupNodeData extends Record<string, unknown> {
  readonly kind: 'fileGroup';
  readonly groupId: string;
  readonly fileId?: generated.SkeletonFileId;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string;
  readonly statsText: string;
  readonly accent: 'amber' | 'cyan' | 'violet' | 'blue' | 'emerald' | 'indigo';
  readonly dimmed: boolean;
  readonly highlighted: boolean;
}

/** 函数卡片自定义节点数据载荷。 */
export interface FnCardNodeData extends Record<string, unknown> {
  readonly kind: 'fnCard';
  readonly fn: generated.SkeletonFunctionSnapshot;
  readonly accent: 'amber' | 'cyan' | 'violet' | 'blue';
  readonly classHeaderLabel?: string;
  readonly dimmed: boolean;
  readonly highlighted: boolean;
  readonly activeEventName?: generated.SkeletonEventName;
}

/** 按插件归组后的订阅文件展示块。 */
export interface EventSubscriberPluginGroup {
  readonly pluginName: string;
  readonly pluginTier: generated.SkeletonPluginTier;
  readonly files: readonly generated.SkeletonPluginListenerSnapshot[];
}

/** 事件接收与插件订阅卡片自定义节点数据载荷。 */
export interface EventCardNodeData extends Record<string, unknown> {
  readonly kind: 'eventCard';
  readonly event: generated.SkeletonEventSnapshot;
  readonly pluginGroups: readonly EventSubscriberPluginGroup[];
  readonly pullGateNote?: string;
  readonly dimmed: boolean;
  readonly highlighted: boolean;
}

/** 中轴插件拓扑装配说明卡自定义节点数据载荷。 */
export interface PluginGroupNodeData extends Record<string, unknown> {
  readonly kind: 'pluginGroup';
  readonly title: string;
  readonly subtitle: string;
  readonly relPath: string;
  readonly tiers: ReadonlyArray<{
    readonly label: string;
    readonly badge: string;
    readonly items: readonly string[];
  }>;
  readonly dimmed: boolean;
  readonly highlighted: boolean;
}

/** 骨架竖图自定义节点联合类型。 */
export type SkeletonSpineNodeData =
  | FileGroupNodeData
  | FnCardNodeData
  | EventCardNodeData
  | PluginGroupNodeData;

/** ReactFlow 节点类型别名。 */
export type SkeletonSpineFlowNode = xyflow.Node<SkeletonSpineNodeData>;

/** ReactFlow 边类型别名。 */
export type SkeletonSpineFlowEdge = xyflow.Edge<{
  readonly category: 'execOrder' | 'coreMount' | 'internalCall' | 'crossCall' | 'eventSerial' | 'eventEmit';
  readonly eventName?: generated.SkeletonEventName;
}>;

/** 单个文件大框内函数的源码行号与竖向位置索引项。 */
export interface FileFnOrderEntry {
  readonly nodeId: string;
  readonly startLine: number;
  readonly y: number;
}

/** 图谱构建输出结果。 */
export interface SkeletonSpineGraphResult {
  readonly nodes: readonly SkeletonSpineFlowNode[];
  readonly edges: readonly SkeletonSpineFlowEdge[];
  readonly boundsById: ReadonlyMap<string, NodeBoundingBox>;
  readonly fileFnOrderByGroup: ReadonlyMap<string, readonly FileFnOrderEntry[]>;
}

/** 视角筛选选项清单（供顶栏切换，遵循 JM003 禁 switch）。 */
export const SPINE_SCOPE_OPTIONS: ReadonlyArray<{
  readonly id: SkeletonSpineScope;
  readonly label: string;
  readonly shortLabel: string;
}> = [
  { id: 'all', label: '全景三栏', shortLabel: '全景三栏' },
  { id: 'boot', label: '仅启动主线（Main + 三大骨架）', shortLabel: '启动主线' },
  { id: 'session', label: '仅对话四关口（Sessions + Tools）', shortLabel: '对话四关口' },
];

/** 核心骨架文件 ID 到视觉强调色的查表。 */
const FILE_ACCENT_MAP: Readonly<Record<generated.SkeletonFileId, 'amber' | 'cyan' | 'violet' | 'blue'>> = {
  main: 'amber',
  resources: 'cyan',
  tools: 'violet',
  sessions: 'blue',
};

/** 布局几何常量（保证所有卡片与大框有充足留白且零重叠）。 */
const LEFT_LANE_X = 48;
const LEFT_GROUP_W = 472;
const CENTER_LANE_X = 640;
const CENTER_GROUP_W = 508;
const RIGHT_LANE_X = 1288;
const RIGHT_GROUP_W = 690;

const GROUP_PAD_X = 22;
const GROUP_HEADER_H = 78;
const GROUP_PAD_BOTTOM = 24;
const CARD_GAP_Y = 20;
const GROUP_GAP_Y = 38;
const TOP_START_Y = 44;

/**
 * 按中文字符与西文宽度估算文本渲染行数，用于确定性计算卡片高度避免重叠。
 * @param text 待估算文本。
 * @param charsPerLine 单行估算容量（按中文字符计）。
 * @returns 估算文本行数（至少 1 行）。
 */
function estimateTextLines(text: string, charsPerLine: number): number {
  let weightedLen = 0;
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    if (code > 127) {
      weightedLen += 1;
      continue;
    }
    weightedLen += 0.56;
  }
  return Math.max(1, Math.ceil(weightedLen / charsPerLine));
}

/**
 * 估算单张函数卡片的渲染高度（留出充裕底部缓冲避免内容撑出边界）。
 * @param fn 函数扫描快照。
 * @param cardWidth 卡片宽度。
 * @param hasClassHeader 是否带类分区眉标。
 * @returns 卡片固定高度（px）。
 */
function estimateFnCardHeight(
  fn: generated.SkeletonFunctionSnapshot,
  cardWidth: number,
  hasClassHeader: boolean,
): number {
  const charsPerLine = Math.max(18, Math.floor((cardWidth - 36) / 13.5));
  let height = 66;
  if (hasClassHeader) {
    height += 24;
  }
  if (fn.isEntryStart === true) {
    height += 24;
  }

  const summaryLines = estimateTextLines(fn.summary, charsPerLine);
  height += summaryLines * 20 + 12;

  if (fn.steps !== undefined && fn.steps.length > 0) {
    height += 14;
    for (const step of fn.steps) {
      const detailLines = estimateTextLines(step.detail, charsPerLine - 2);
      height += 24 + detailLines * 18 + 14;
    }
  }

  if (fn.emittedEvents.length > 0) {
    height += 34;
  }
  return height + 14;
}

/**
 * 将事件订阅记录按插件名归组，使多文件插件清晰呈现在同一插件小框内。
 * @param listeners 真实扫描出的插件监听列表。
 * @returns 按插件名分组的只读数组。
 */
export function groupListenersByPlugin(
  listeners: readonly generated.SkeletonPluginListenerSnapshot[],
): readonly EventSubscriberPluginGroup[] {
  const groupMap = new Map<
    string,
    {
      readonly pluginName: string;
      readonly pluginTier: generated.SkeletonPluginTier;
      readonly files: generated.SkeletonPluginListenerSnapshot[];
    }
  >();

  for (const item of listeners) {
    const existing = groupMap.get(item.pluginName);
    if (existing !== undefined) {
      existing.files.push(item);
      continue;
    }
    groupMap.set(item.pluginName, {
      pluginName: item.pluginName,
      pluginTier: item.pluginTier,
      files: [item],
    });
  }

  return [...groupMap.values()];
}

/**
 * 估算单张右侧事件接收卡的渲染高度。
 * @param event 事件扫描快照。
 * @param pluginGroups 已按插件名归组的订阅列表。
 * @param hasPullGateNote 是否附带拉式审批说明。
 * @returns 卡片高度（px）。
 */
function estimateEventCardHeight(
  event: generated.SkeletonEventSnapshot,
  pluginGroups: readonly EventSubscriberPluginGroup[],
  hasPullGateNote: boolean,
): number {
  let height = 74;
  height += estimateTextLines(event.summary, 42) * 20 + 12;

  if (pluginGroups.length === 0) {
    height += 44;
  }
  if (pluginGroups.length > 0) {
    height += 12;
    for (const group of pluginGroups) {
      height += 30;
      for (const listener of group.files) {
        const rowLines = estimateTextLines(listener.roleSummary, 30);
        height += Math.max(24, rowLines * 18 + 8);
      }
      height += 12;
    }
  }

  if (hasPullGateNote) {
    height += 44;
  }

  if (event.dispatchObservers.length > 0) {
    height += 26 + event.dispatchObservers.length * 28;
  }

  return height + 16;
}

/**
 * 构造事件聚焦高亮集合：选中某个事件时，精准点亮发射函数、所属文件大框、目标事件卡与直连边。
 * @param snapshot 全量骨架快照。
 * @param activeEventName 当前聚焦事件名（未选中为 undefined）。
 * @param selectedNodeId 当前点击的任意节点 ID（未选中为 undefined）。
 * @returns 高亮节点集合与高亮事件集合。
 */
function computeHighlightSets(
  snapshot: generated.SkeletonSpineSnapshotData,
  activeEventName: generated.SkeletonEventName | undefined,
  selectedNodeId: string | undefined,
): {
  readonly isFiltering: boolean;
  readonly highlightedNodeIds: ReadonlySet<string>;
  readonly highlightedEventNames: ReadonlySet<generated.SkeletonEventName>;
} {
  const highlightedNodeIds = new Set<string>();
  const highlightedEventNames = new Set<generated.SkeletonEventName>();

  if (activeEventName !== undefined) {
    highlightedEventNames.add(activeEventName);
    const ev = snapshot.events.find((item) => item.name === activeEventName);
    if (ev !== undefined) {
      highlightedNodeIds.add(ev.emitterFunctionId);
      highlightedNodeIds.add(`group:${ev.emitterFileId}`);
      highlightedNodeIds.add(`event:${ev.name}`);
      let sectionGroupId = 'group:events-lifecycle';
      if (ev.section === 'session') {
        sectionGroupId = 'group:events-session';
      }
      highlightedNodeIds.add(sectionGroupId);
    }
    return { isFiltering: true, highlightedNodeIds, highlightedEventNames };
  }

  if (selectedNodeId !== undefined) {
    highlightedNodeIds.add(selectedNodeId);
    for (const ev of snapshot.events) {
      const eventNodeId = `event:${ev.name}`;
      if (ev.emitterFunctionId === selectedNodeId || eventNodeId === selectedNodeId) {
        highlightedEventNames.add(ev.name);
        highlightedNodeIds.add(ev.emitterFunctionId);
        highlightedNodeIds.add(`group:${ev.emitterFileId}`);
        highlightedNodeIds.add(eventNodeId);
        let sectionGroupId = 'group:events-lifecycle';
        if (ev.section === 'session') {
          sectionGroupId = 'group:events-session';
        }
        highlightedNodeIds.add(sectionGroupId);
      }
    }
    return { isFiltering: true, highlightedNodeIds, highlightedEventNames };
  }

  return { isFiltering: false, highlightedNodeIds, highlightedEventNames };
}

/**
 * 构建完整无重叠的骨架竖图 ReactFlow 节点与连线集合。
 * @param input 视图筛选、聚焦事件与快照源配置。
 * @returns ReactFlow 节点数组、边数组、绝对边界框与每文件函数排序校验索引。
 */
export function buildSkeletonSpineGraph(input?: {
  readonly snapshot?: generated.SkeletonSpineSnapshotData;
  readonly scope?: SkeletonSpineScope;
  readonly activeEventName?: generated.SkeletonEventName;
  readonly selectedNodeId?: string;
}): SkeletonSpineGraphResult {
  const snapshot = input?.snapshot ?? generated.SKELETON_SPINE_SNAPSHOT;
  const scope = input?.scope ?? 'all';
  const activeEventName = input?.activeEventName;
  const selectedNodeId = input?.selectedNodeId;

  const highlight = computeHighlightSets(snapshot, activeEventName, selectedNodeId);
  const nodes: SkeletonSpineFlowNode[] = [];
  const edges: SkeletonSpineFlowEdge[] = [];
  const boundsById = new Map<string, NodeBoundingBox>();
  const fileFnOrderByGroup = new Map<
    string,
    Array<{ readonly nodeId: string; readonly startLine: number; readonly y: number }>
  >();

  const fileMap = new Map<generated.SkeletonFileId, generated.SkeletonFileSnapshot>();
  for (const fileItem of snapshot.files) {
    fileMap.set(fileItem.id, fileItem);
  }

  /**
   * 构造单个核心骨架文件大框及其按 startLine 严格升序排列的全部函数子卡片。
   * @param fileId 核心骨架文件标识。
   * @param groupX 大框绝对 X 坐标。
   * @param groupY 大框绝对 Y 坐标。
   * @param groupW 大框宽度。
   * @returns 布局完成后的大框总高度。
   */
  const mountFileGroup = (
    fileId: generated.SkeletonFileId,
    groupX: number,
    groupY: number,
    groupW: number,
  ): number => {
    const fileSnap = fileMap.get(fileId);
    if (fileSnap === undefined) return 0;

    const groupId = `group:${fileId}`;
    const accent = FILE_ACCENT_MAP[fileId];
    const fnWidth = groupW - GROUP_PAD_X * 2;
    const sortedFns = [...fileSnap.functions].sort((left, right) => left.startLine - right.startLine);

    let cursorY = GROUP_HEADER_H;
    const seenClasses = new Set<string>();
    const childEntries: Array<{
      readonly node: SkeletonSpineFlowNode;
      readonly box: NodeBoundingBox;
      readonly startLine: number;
      readonly relY: number;
    }> = [];

    for (const fn of sortedFns) {
      let classHeaderLabel: string | undefined;
      if (fn.className !== undefined && !seenClasses.has(fn.className)) {
        seenClasses.add(fn.className);
        classHeaderLabel = `class ${fn.className}`;
      }
      const cardHeight = estimateFnCardHeight(fn, fnWidth, classHeaderLabel !== undefined);
      const isHighlighted = highlight.highlightedNodeIds.has(fn.id);
      const isDimmed = highlight.isFiltering && !isHighlighted;

      const fnNode: SkeletonSpineFlowNode = {
        id: fn.id,
        type: 'fnCardNode',
        parentId: groupId,
        extent: 'parent',
        draggable: false,
        selectable: true,
        position: { x: GROUP_PAD_X, y: cursorY },
        style: { width: fnWidth, height: cardHeight },
        data: {
          kind: 'fnCard',
          fn,
          accent,
          classHeaderLabel,
          dimmed: isDimmed,
          highlighted: isHighlighted,
          activeEventName,
        },
      };

      childEntries.push({
        node: fnNode,
        box: {
          id: fn.id,
          parentId: groupId,
          x: groupX + GROUP_PAD_X,
          y: groupY + cursorY,
          width: fnWidth,
          height: cardHeight,
        },
        startLine: fn.startLine,
        relY: cursorY,
      });

      cursorY += cardHeight + CARD_GAP_Y;
    }

    const groupHeight = Math.max(GROUP_HEADER_H + 80, cursorY - CARD_GAP_Y + GROUP_PAD_BOTTOM);
    const groupHighlighted = highlight.highlightedNodeIds.has(groupId);
    const groupDimmed = highlight.isFiltering && !groupHighlighted;

    const statsText =
      `L1-${String(fileSnap.totalLines)} · 纯代码 ${String(fileSnap.pureCodeLines)} 行`
      + ` · ${String(sortedFns.length)} 个函数`;

    nodes.push({
      id: groupId,
      type: 'fileGroupNode',
      draggable: false,
      selectable: true,
      position: { x: groupX, y: groupY },
      style: { width: groupW, height: groupHeight },
      data: {
        kind: 'fileGroup',
        groupId,
        fileId,
        title: fileSnap.title,
        subtitle: fileSnap.subtitle,
        badge: fileSnap.serviceBadge,
        statsText,
        accent,
        dimmed: groupDimmed,
        highlighted: groupHighlighted,
      },
    });
    boundsById.set(groupId, {
      id: groupId,
      x: groupX,
      y: groupY,
      width: groupW,
      height: groupHeight,
    });

    const orderList: Array<{ readonly nodeId: string; readonly startLine: number; readonly y: number }> = [];
    for (const child of childEntries) {
      nodes.push(child.node);
      boundsById.set(child.box.id, child.box);
      orderList.push({ nodeId: child.box.id, startLine: child.startLine, y: child.relY });
    }
    fileFnOrderByGroup.set(groupId, orderList);

    return groupHeight;
  };

  //M 左栏：三大基础骨架服务（根据视角决定是否展示 Resources）。
  let leftCursorY = TOP_START_Y;
  const showResources = scope !== 'session';
  if (showResources) {
    const resH = mountFileGroup('resources', LEFT_LANE_X, leftCursorY, LEFT_GROUP_W);
    leftCursorY += resH + GROUP_GAP_Y;
  }

  const toolsH = mountFileGroup('tools', LEFT_LANE_X, leftCursorY, LEFT_GROUP_W);
  leftCursorY += toolsH + GROUP_GAP_Y;

  mountFileGroup('sessions', LEFT_LANE_X, leftCursorY, LEFT_GROUP_W);

  //M 中轴：src/Main.ts 主装配竖轴 + plugins/Index.ts 拓扑总装卡（session 聚焦模式下隐藏）。
  const showMainSpine = scope !== 'session';
  if (showMainSpine) {
    const mainH = mountFileGroup('main', CENTER_LANE_X, TOP_START_Y, CENTER_GROUP_W);
    const pluginsBoxY = TOP_START_Y + mainH + GROUP_GAP_Y;
    const pluginsBoxH = 310;
    const pluginsNodeId = 'group:plugins-index';
    const pluginsHighlighted = highlight.highlightedNodeIds.has(pluginsNodeId);
    const pluginsDimmed = highlight.isFiltering && !pluginsHighlighted;

    nodes.push({
      id: pluginsNodeId,
      type: 'pluginGroupNode',
      draggable: false,
      selectable: true,
      position: { x: CENTER_LANE_X, y: pluginsBoxY },
      style: { width: CENTER_GROUP_W, height: pluginsBoxH },
      data: {
        kind: 'pluginGroup',
        title: 'src/plugins/Index.ts · 插件拓扑总装台',
        subtitle: 'createApp Step 2 经此按 inject / optionalInject 排序挂载，严守骨架单向边界',
        relPath: 'src/plugins/Index.ts',
        tiers: [
          {
            label: '12 个正式生产插件',
            badge: 'CANONICAL',
            items: [
              'db',
              'auth',
              'security-gate',
              'programs',
              'runtime-tools',
              'trace',
              'memory',
              'ctlist',
              'agent-core',
              'collab',
              'feishu',
              'web-api',
            ],
          },
          {
            label: '3 个按需扩展插件',
            badge: 'EXTENSION',
            items: ['jev-decision', 'peer-node', 'playground'],
          },
          {
            label: '1 个测试验证插件',
            badge: 'TEST',
            items: ['mock-echo（验证四关口与 ready 时序）'],
          },
        ],
        dimmed: pluginsDimmed,
        highlighted: pluginsHighlighted,
      },
    });
    boundsById.set(pluginsNodeId, {
      id: pluginsNodeId,
      x: CENTER_LANE_X,
      y: pluginsBoxY,
      width: CENTER_GROUP_W,
      height: pluginsBoxH,
    });
  }

  //M 右栏：A 区（启动与生命周期 3 事件）+ B 区（会话四关口与状态通知 6 事件）。
  let rightLaneX = RIGHT_LANE_X;
  if (scope === 'session') {
    rightLaneX = CENTER_LANE_X + 60;
  }
  let rightCursorY = TOP_START_Y;

  /**
   * 构造右侧事件区块大框及其内部全部事件接收 + 插件订阅卡片。
   * @param section 区块标识（lifecycle / session）。
   * @param groupId 大框节点 ID。
   * @param title 大框主标题。
   * @param subtitle 大框副标题。
   * @param badge 右上角徽标。
   * @param accent 主题强调色。
   * @param startY 起始 Y 坐标。
   * @returns 区块大框高度。
   */
  const mountEventSection = (
    section: 'lifecycle' | 'session',
    groupId: string,
    title: string,
    subtitle: string,
    badge: string,
    accent: 'emerald' | 'indigo',
    startY: number,
  ): number => {
    const sectionEvents = snapshot.events.filter((ev) => ev.section === section);
    const cardW = RIGHT_GROUP_W - GROUP_PAD_X * 2;
    let cursorY = GROUP_HEADER_H;
    const childEntries: Array<{ readonly node: SkeletonSpineFlowNode; readonly box: NodeBoundingBox }> = [];

    for (const ev of sectionEvents) {
      const pluginGroups = groupListenersByPlugin(ev.listeners);
      let pullGateNote: string | undefined;
      if (ev.name === 'session/before-tool') {
        pullGateNote = '拉式安全闸门补充：security-gate（Decision.ts / Approval.ts）由高危工具按需拉式调用，与关口三协同防越权。';
      }
      if (ev.name === 'session/after-tool') {
        pullGateNote = '生产插件扩展预留位：当前由 mock-echo 自动化验证改写/喊停能力，trace 经旁路全量留痕。';
      }

      const cardH = estimateEventCardHeight(ev, pluginGroups, pullGateNote !== undefined);
      const evNodeId = `event:${ev.name}`;
      const isHighlighted = highlight.highlightedNodeIds.has(evNodeId);
      const isDimmed = highlight.isFiltering && !isHighlighted;

      const evNode: SkeletonSpineFlowNode = {
        id: evNodeId,
        type: 'eventCardNode',
        parentId: groupId,
        extent: 'parent',
        draggable: false,
        selectable: true,
        position: { x: GROUP_PAD_X, y: cursorY },
        style: { width: cardW, height: cardH },
        data: {
          kind: 'eventCard',
          event: ev,
          pluginGroups,
          pullGateNote,
          dimmed: isDimmed,
          highlighted: isHighlighted,
        },
      };

      childEntries.push({
        node: evNode,
        box: {
          id: evNodeId,
          parentId: groupId,
          x: rightLaneX + GROUP_PAD_X,
          y: startY + cursorY,
          width: cardW,
          height: cardH,
        },
      });

      cursorY += cardH + CARD_GAP_Y;
    }

    const groupH = Math.max(GROUP_HEADER_H + 80, cursorY - CARD_GAP_Y + GROUP_PAD_BOTTOM);
    const groupHighlighted = highlight.highlightedNodeIds.has(groupId);
    const groupDimmed = highlight.isFiltering && !groupHighlighted;

    nodes.push({
      id: groupId,
      type: 'fileGroupNode',
      draggable: false,
      selectable: true,
      position: { x: rightLaneX, y: startY },
      style: { width: RIGHT_GROUP_W, height: groupH },
      data: {
        kind: 'fileGroup',
        groupId,
        title,
        subtitle,
        badge,
        statsText: `${String(sectionEvents.length)} 个骨架事件 · 真实插件订阅文件与行号直接展开`,
        accent,
        dimmed: groupDimmed,
        highlighted: groupHighlighted,
      },
    });
    boundsById.set(groupId, {
      id: groupId,
      x: rightLaneX,
      y: startY,
      width: RIGHT_GROUP_W,
      height: groupH,
    });

    for (const child of childEntries) {
      nodes.push(child.node);
      boundsById.set(child.box.id, child.box);
    }
    return groupH;
  };

  const showLifecycleEvents = scope !== 'session';
  if (showLifecycleEvents) {
    const lifecycleH = mountEventSection(
      'lifecycle',
      'group:events-lifecycle',
      'A 区 · 启动与生命周期事件总线',
      '由 Main.ts 与 Resources.ts 发射，驱动各插件挂载路由、开工初始化与配置热刷新',
      '3 核心生命周期事件',
      'emerald',
      rightCursorY,
    );
    rightCursorY += lifecycleH + GROUP_GAP_Y;
  }

  const showSessionEvents = scope !== 'boot';
  if (showSessionEvents) {
    mountEventSection(
      'session',
      'group:events-session',
      'B 区 · 会话四关口与状态通知总线',
      '严格区分 ctx.serial（可拦截/改写/喊停四关口）与 ctx.emit（只读异步通知）',
      '4 关口 + 2 通知',
      'indigo',
      rightCursorY,
    );
  }

  const visibleNodeIds = new Set(nodes.map((node) => node.id));

  /**
   * 仅在源/目标节点均处于当前视角时追加边，自动应用高亮或淡出样式。
   * @param edge 待追加的 ReactFlow 边定义。
   */
  const pushEdgeIfVisible = (edge: SkeletonSpineFlowEdge): void => {
    if (!visibleNodeIds.has(edge.source) || !visibleNodeIds.has(edge.target)) return;

    const evName = edge.data?.eventName;
    let isHit = false;
    if (evName !== undefined && highlight.highlightedEventNames.has(evName)) {
      isHit = true;
    }
    if (
      evName === undefined
      && highlight.highlightedNodeIds.has(edge.source)
      && highlight.highlightedNodeIds.has(edge.target)
    ) {
      isHit = true;
    }

    let opacity = 1;
    if (highlight.isFiltering && !isHit) {
      opacity = 0.14;
    }
    let animated = edge.animated === true;
    if (highlight.isFiltering && isHit) {
      animated = true;
    }

    edges.push({
      ...edge,
      animated,
      style: {
        ...edge.style,
        opacity,
      },
    });
  };

  //M 1. Main.ts 显式执行顺序编号箭头（源码从上到下，执行顺序从底部入口向上调用）。
  pushEdgeIfVisible({
    id: 'edge:main-order-1',
    source: 'main:isMainEntry',
    sourceHandle: 'right-src',
    target: 'main:runMain',
    targetHandle: 'right-tgt',
    type: 'smoothstep',
    animated: true,
    label: '① 入口启动',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#f59e0b' },
    style: { stroke: '#f59e0b', strokeWidth: 2.4 },
    labelStyle: { fill: '#f59e0b', fontWeight: 700, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.94 },
    labelBgPadding: [6, 3],
    labelBgBorderRadius: 6,
    data: { category: 'execOrder' },
  });

  pushEdgeIfVisible({
    id: 'edge:main-order-2',
    source: 'main:runMain',
    sourceHandle: 'right-src',
    target: 'main:createApp',
    targetHandle: 'right-tgt',
    type: 'smoothstep',
    animated: true,
    label: '② 装配启动',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#f59e0b' },
    style: { stroke: '#f59e0b', strokeWidth: 2.4 },
    labelStyle: { fill: '#f59e0b', fontWeight: 700, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.94 },
    labelBgPadding: [6, 3],
    labelBgBorderRadius: 6,
    data: { category: 'execOrder' },
  });

  pushEdgeIfVisible({
    id: 'edge:main-order-3',
    source: 'main:runMain',
    sourceHandle: 'left-src',
    target: 'main:close',
    targetHandle: 'left-tgt',
    type: 'smoothstep',
    label: '③ 退出清理',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#94a3b8' },
    style: { stroke: '#94a3b8', strokeWidth: 1.6, strokeDasharray: '5 4' },
    labelStyle: { fill: '#94a3b8', fontWeight: 600, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [5, 2],
    labelBgBorderRadius: 5,
    data: { category: 'execOrder' },
  });

  //M 2. Main.ts 挂载 3 大核心骨架服务与插件拓扑总装台。
  pushEdgeIfVisible({
    id: 'edge:mount-resources',
    source: 'main:createApp',
    sourceHandle: 'left-src',
    target: 'resources:constructor',
    targetHandle: 'right-tgt',
    type: 'bezier',
    label: '1. 挂载 Resources',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#06b6d4' },
    style: { stroke: '#06b6d4', strokeWidth: 2 },
    labelStyle: { fill: '#06b6d4', fontWeight: 700, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [5, 2],
    labelBgBorderRadius: 5,
    data: { category: 'coreMount' },
  });

  pushEdgeIfVisible({
    id: 'edge:mount-tools',
    source: 'main:createApp',
    sourceHandle: 'left-src',
    target: 'tools:constructor',
    targetHandle: 'right-tgt',
    type: 'bezier',
    label: '2. 挂载 Tools',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#8b5cf6' },
    style: { stroke: '#8b5cf6', strokeWidth: 2 },
    labelStyle: { fill: '#8b5cf6', fontWeight: 700, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [5, 2],
    labelBgBorderRadius: 5,
    data: { category: 'coreMount' },
  });

  pushEdgeIfVisible({
    id: 'edge:mount-sessions',
    source: 'main:createApp',
    sourceHandle: 'left-src',
    target: 'sessions:Sessions.constructor',
    targetHandle: 'right-tgt',
    type: 'bezier',
    label: '3. 挂载 Sessions',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#3b82f6' },
    style: { stroke: '#3b82f6', strokeWidth: 2 },
    labelStyle: { fill: '#3b82f6', fontWeight: 700, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [5, 2],
    labelBgBorderRadius: 5,
    data: { category: 'coreMount' },
  });

  pushEdgeIfVisible({
    id: 'edge:main-to-plugins',
    source: 'group:main',
    sourceHandle: 'bottom',
    target: 'group:plugins-index',
    targetHandle: 'top',
    type: 'smoothstep',
    label: 'Step 2 · 拓扑排序挂载插件',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#f59e0b' },
    style: { stroke: '#f59e0b', strokeWidth: 1.8, strokeDasharray: '4 3' },
    labelStyle: { fill: '#f59e0b', fontWeight: 600, fontSize: 11 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [5, 2],
    labelBgBorderRadius: 5,
    data: { category: 'coreMount' },
  });

  //M 3. 核心骨架文件内部调用顺序边。
  const internalCallSpecs: ReadonlyArray<{
    readonly id: string;
    readonly source: string;
    readonly target: string;
    readonly label: string;
    readonly color: string;
  }> = [
    {
      id: 'edge:res-reload-apply',
      source: 'resources:reloadConfig',
      target: 'resources:applyConfig',
      label: '校验后生效',
      color: '#06b6d4',
    },
    {
      id: 'edge:ses-send-append',
      source: 'sessions:Session.send',
      target: 'sessions:Session.append',
      label: '入历史',
      color: '#3b82f6',
    },
    {
      id: 'edge:ses-stop-transition',
      source: 'sessions:Session.stop',
      target: 'sessions:Session.transition',
      label: '切 stopped',
      color: '#3b82f6',
    },
    {
      id: 'edge:ses-run-step',
      source: 'sessions:Session.run',
      target: 'sessions:Session.runOneStep',
      label: '循环单步',
      color: '#60a5fa',
    },
    {
      id: 'edge:ses-step-tools',
      source: 'sessions:Session.runOneStep',
      target: 'sessions:Session.executeToolCalls',
      label: '派发工具',
      color: '#60a5fa',
    },
    {
      id: 'edge:ses-tools-append',
      source: 'sessions:Session.executeToolCalls',
      target: 'sessions:Session.append',
      label: '工具结果入历史',
      color: '#60a5fa',
    },
    {
      id: 'edge:ses-create-new',
      source: 'sessions:Sessions.create',
      target: 'sessions:Session.constructor',
      label: 'new Session',
      color: '#38bdf8',
    },
  ];

  for (const callSpec of internalCallSpecs) {
    pushEdgeIfVisible({
      id: callSpec.id,
      source: callSpec.source,
      sourceHandle: 'left-src',
      target: callSpec.target,
      targetHandle: 'left-tgt',
      type: 'smoothstep',
      label: callSpec.label,
      markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: callSpec.color },
      style: { stroke: callSpec.color, strokeWidth: 1.5, strokeDasharray: '4 3' },
      labelStyle: { fill: callSpec.color, fontWeight: 600, fontSize: 10 },
      labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.9 },
      labelBgPadding: [4, 2],
      labelBgBorderRadius: 4,
      data: { category: 'internalCall' },
    });
  }

  //M 4. 跨骨架文件协同边（Sessions.ts → Tools.ts）。
  pushEdgeIfVisible({
    id: 'edge:cross-step-listTools',
    source: 'sessions:Session.runOneStep',
    sourceHandle: 'left-src',
    target: 'tools:listForKind',
    targetHandle: 'left-tgt',
    type: 'bezier',
    label: '拉取工具表',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#a78bfa' },
    style: { stroke: '#a78bfa', strokeWidth: 1.8 },
    labelStyle: { fill: '#a78bfa', fontWeight: 700, fontSize: 10 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [4, 2],
    labelBgBorderRadius: 4,
    data: { category: 'crossCall' },
  });

  pushEdgeIfVisible({
    id: 'edge:cross-exec-toolExecute',
    source: 'sessions:Session.executeToolCalls',
    sourceHandle: 'left-src',
    target: 'tools:execute',
    targetHandle: 'left-tgt',
    type: 'bezier',
    label: '调 ctx.tools.execute',
    markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: '#a78bfa' },
    style: { stroke: '#a78bfa', strokeWidth: 2 },
    labelStyle: { fill: '#a78bfa', fontWeight: 700, fontSize: 10 },
    labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.92 },
    labelBgPadding: [5, 2],
    labelBgBorderRadius: 4,
    data: { category: 'crossCall' },
  });

  //M 5. 全部 9 个核心事件发射连线（发射函数 → 右栏事件接收卡）。
  for (const ev of snapshot.events) {
    const isSerial = ev.dispatchKind === 'serial';
    let strokeColor = '#10b981';
    let dashPattern: string | undefined = '6 4';
    let category: 'eventSerial' | 'eventEmit' = 'eventEmit';
    let prefixTag = 'emit';
    if (isSerial) {
      strokeColor = '#f59e0b';
      dashPattern = undefined;
      category = 'eventSerial';
      prefixTag = 'serial';
    }

    pushEdgeIfVisible({
      id: `edge:event:${ev.name}`,
      source: ev.emitterFunctionId,
      sourceHandle: 'right-src',
      target: `event:${ev.name}`,
      targetHandle: 'left-tgt',
      type: 'bezier',
      label: `${prefixTag} · ${ev.name} (L${String(ev.emitLine)})`,
      markerEnd: { type: xyflow.MarkerType.ArrowClosed, color: strokeColor },
      style: {
        stroke: strokeColor,
        strokeWidth: 2.1,
        strokeDasharray: dashPattern,
      },
      labelStyle: { fill: strokeColor, fontWeight: 700, fontSize: 10.5 },
      labelBgStyle: { fill: 'var(--jb-spine-edge-bg, #12161d)', fillOpacity: 0.94 },
      labelBgPadding: [6, 3],
      labelBgBorderRadius: 6,
      data: { category, eventName: ev.name },
    });
  }

  return {
    nodes,
    edges,
    boundsById,
    fileFnOrderByGroup,
  };
}
