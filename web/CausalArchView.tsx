/**
 * JimuBots 架构画布视图组件（全屏双层无限画布 + 浮动玻璃控制层 + 插件函数级内部画布 + 需求工作区）：
 * - 一级全景画布：8 大插件与公共核心分区 + 4 条端到端因果链路 + 31 核心节点（支持直接滚轮缩放）；
 * - 二级插件内部画布：点击「进入内部画布 ↗」或「钻入飞书插件全函数图」即下钻至插件源码级函数流画布
 *   （feishu 金标 27 函数 + 6 存储表 + 12 TS 类型 + 跨插件端口全图呈现，其余 7 大分区全覆盖支持）；
 * - 蓝字误选彻底根治：全画布与悬浮控制层禁选文本 + pointerdown 清理 stray 选区，仅右抽屉源码与输入框可选；
 * - 悬浮右侧详情抽屉默认收起，点击任意分区、一级节点、二级函数/表/类型/端口或连线滑出并支持扩宽与提需求。
 */
import * as antdIcons from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import * as antd from 'antd';
import * as react from 'react';
import * as api from './Api.ts';
import * as causalData from './CausalArchData.ts';
import * as walkthrough from './CausalArchWalkthrough.ts';
import * as nativeLinks from './NativeLinks.ts';
import type * as types from './Types.ts';

/** 左侧悬浮图标轨切换页签标识。 */
type LeftRailTab = 'chains' | 'zones' | 'legend';

/** 插件详单右侧悬浮抽屉内部结构化页签标识。 */
type ZoneBlueprintTab = 'overview' | 'functions' | 'tables' | 'types' | 'connections' | 'runtime';

/** 全局搜索命中结果条目（支持一级节点，以及二级插件内部函数/表/类型/端口直达）。 */
interface ArchSearchHitItem {
  readonly key: string;
  readonly kindLabel: string;
  readonly title: string;
  readonly subtitle: string;
  readonly zoneId: causalData.ArchZoneId;
  readonly nodeId?: string;
  readonly internalCardId?: string;
  readonly preferredTab?: ZoneBlueprintTab;
}

/** CausalArchView 组件入参契约（全部可选，支持零参直接挂载）。 */
export interface CausalArchViewProps {
  readonly active?: boolean;                                /** 当前架构画布页签是否激活 */
  readonly isCompactViewport?: boolean;                     /** 是否处于手机端窄屏视图（< 768px） */
  readonly standaloneWorkbench?: boolean;                   /** 是否运行于独立工作台子路径 */
  readonly archHref?: string;                               /** 可选自定义静态全览图谱（/arch）地址 */
  readonly initialChainId?: causalData.CausalChainFilterId; /** 可选初始激活的因果主线 ID */
  readonly onOpenStaticArch?: () => void;                   /** 可选点击「打开静态全览图谱（/arch）」回调 */
  readonly onNavigateMode?: (mode: string) => void;         /** 可选切换控制台主模式回调 */
}

/** 静态蓝图模式下拉选项值常量。 */
const STATIC_BLUEPRINT_ID = 'static';

/** 内部边标签点击选择回调上下文（避免每次渲染重建 EDGE_TYPES）。 */
const EdgeSelectContext = react.createContext<(edgeId: string) => void>(() => undefined);

/** 内部插件分区标题点击高亮回调上下文（避免每次渲染重建 NODE_TYPES）。 */
const ZoneSelectContext = react.createContext<(zoneId: causalData.ArchZoneId) => void>(() => undefined);

/** 内部插件分区钻入二级函数画布回调上下文（避免每次渲染重建 NODE_TYPES）。 */
const ZoneDrillContext = react.createContext<(zoneId: causalData.ArchZoneId) => void>(() => undefined);

/** 分步导览当前激活步骤节点上下文（避免修改静态节点数据或重建 NODE_TYPES）。 */
const WalkthroughActiveContext = react.createContext<
  { readonly nodeId: string; readonly stepNumber: number } | undefined
>(undefined);

/** 4 步界面引导高亮区域中文标签查表（遵循 JM003 禁 switch）。 */
const ONBOARDING_AREA_LABELS: Readonly<Record<walkthrough.ArchOnboardingStep['highlightArea'], string>> = {
  topbar: '重点操作区 · 左上角主控与分步导览按钮',
  replay: '重点操作区 · 右上角真实运行回放下拉框',
  inspector: '重点操作区 · 右侧变量详单与需求抽屉',
  drill: '重点操作区 · 分区「进入内部画布 ↗」开关',
};

/** 节点 A→B 相对角色徽标展示查表（遵循 JM003 禁 switch）。 */
const RELATION_ROLE_LABEL: Readonly<Record<causalData.CausalFlowNodeData['relationRole'], string>> = {
  none: '',
  focus: '当前聚焦',
  upstream: '上游触发',
  downstream: '下游必达',
};

/** 节点分类 Tag 颜色查表（遵循 JM003 禁 switch）。 */
const NODE_KIND_TAG_COLOR: Readonly<Record<causalData.CausalNodeKind, string>> = {
  variable: 'blue',
  function: 'cyan',
  event: 'volcano',
};

/** 二级内部卡片分类 Tag 颜色查表（JM003 禁 switch）。 */
const INTERNAL_KIND_TAG_COLOR: Readonly<Record<causalData.InternalNodeKind, string>> = {
  fn: 'cyan',
  table: 'geekblue',
  type: 'blue',
  port: 'purple',
};

/** 存储类型中文徽标查表（遵循 JM003 禁 switch）。 */
const TABLE_KIND_META: Readonly<
  Record<causalData.PluginTableSpec['kind'], { readonly label: string; readonly color: string }>
> = {
  sqlite: { label: 'SQLite 表', color: 'geekblue' },
  file: { label: '持久化文件', color: 'green' },
  memory: { label: '内存缓存/锁', color: 'orange' },
  config: { label: 'YAML 配置', color: 'purple' },
};

/** TS 类型语法分类颜色查表（遵循 JM003 禁 switch）。 */
const TYPE_KIND_COLOR: Readonly<Record<causalData.PluginTypeSpec['kind'], string>> = {
  interface: 'blue',
  type: 'cyan',
  class: 'magenta',
};

/** 二级内部画布类别筛选选项（JM003 禁 switch）。 */
const INTERNAL_FILTER_ITEMS: ReadonlyArray<{
  readonly key: causalData.InternalNodeKind | 'all';
  readonly label: string;
}> = [
  { key: 'all', label: '全部成员' },
  { key: 'fn', label: 'FN 函数/类' },
  { key: 'table', label: 'TABLE 表/缓存' },
  { key: 'type', label: 'TYPE 类型' },
  { key: 'port', label: 'PORT 跨区端口' },
];

/**
 * 清理画布或控制栏拖拽/误触产生的浏览器蓝色文本选区（输入框与右栏可复制源码块除外）。
 * @param target 触发指针事件的 DOM 目标。
 */
export function clearStrayCanvasSelection(target: EventTarget | null): void {
  if (typeof window === 'undefined' || !(target instanceof Element)) return;

  const keepSelected = target.closest('input, textarea, pre, code, .jb-causal-inspector-selectable');
  if (keepSelected !== null) return;

  window.getSelection()?.removeAllRanges();
}

/**
 * 提取路径末两级短名用于紧凑节点卡片角标展示。
 * @param filePath 源码相对路径。
 * @returns 紧凑文件名（如 `feishu/Transport.ts`）。
 */
function getCompactFileLabel(filePath: string): string {
  const parts = filePath.split('/');
  if (parts.length <= 2) return filePath;

  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * 安全序列化实时变量字段值为展示文本。
 * @param val 脱敏后的未知字段值。
 * @returns 格式化展示文本。
 */
function formatFieldValueText(val: unknown): string {
  if (typeof val === 'string') return val;

  return JSON.stringify(val);
}

/**
 * 计算静态全览图谱（/arch）自适配相对地址。
 * @param props 组件属性。
 * @returns 静态全览图谱入口地址。
 */
function getStaticArchHref(props: CausalArchViewProps): string {
  if (props.archHref !== undefined && props.archHref.trim().length > 0) {
    return props.archHref.trim();
  }
  if (props.standaloneWorkbench === true) return '../arch/';

  return api.resolveAppRelativeHref('./arch/');
}

/**
 * 安全写入系统剪贴板（兼容无 Clipboard API 环境降级）。
 * @param text 待复制纯文本。
 * @returns 是否写入成功。
 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      //G 剪贴板权限受限时降级 textarea 拷贝。
    }
  }
  if (typeof document === 'undefined') return false;

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 全维搜索一级图谱节点及全部 8 大插件内部函数/数据表/类型/端口，支持直接钻入对应内部画布。
 * @param rawQuery 用户输入的搜索关键词。
 * @param activeInternalGraph 当前正在浏览的二级内部画布（可选）。
 * @returns 合并去重后的快捷跳转命中列表。
 */
function searchArchAllTargets(
  rawQuery: string,
  activeInternalGraph?: causalData.PluginInternalGraph,
): readonly ArchSearchHitItem[] {
  const cleanQuery = rawQuery.trim().toLowerCase();
  if (cleanQuery.length === 0) return [];

  const hits: ArchSearchHitItem[] = [];
  const seenKeys = new Set<string>();

  if (activeInternalGraph !== undefined) {
    for (const card of activeInternalGraph.nodes) {
      const hay = `${card.title} ${card.symbolName} ${card.filePath} ${card.summary} ${card.signatureOrHint}`
        .toLowerCase();
      if (!hay.includes(cleanQuery)) {
        continue;
      }
      const key = `internal:${card.id}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      hits.push({
        key,
        kindLabel: card.badgeLabel,
        title: card.symbolName,
        subtitle: `当前画布 · ${card.title}`,
        zoneId: card.zoneId,
        internalCardId: card.id,
      });
    }
  }

  const nodeHits = causalData.searchCausalNodes(rawQuery);
  for (const node of nodeHits) {
    const key = `node:${node.id}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    hits.push({
      key,
      kindLabel: causalData.getNodeKindMeta(node.kind).shortBadge,
      title: node.title,
      subtitle: `${node.filePath} · ${node.symbolName}`,
      zoneId: node.zoneId,
      nodeId: node.id,
    });
  }

  for (const zone of causalData.ARCH_ZONES) {
    const blueprint = causalData.getZoneBlueprint(zone.id);
    for (const fnItem of blueprint.functions) {
      const hay = `${fnItem.name} ${fnItem.filePath} ${fnItem.purpose} ${fnItem.signature}`.toLowerCase();
      if (!hay.includes(cleanQuery)) {
        continue;
      }
      const internalId = `${zone.id}:fn:${fnItem.name}`;
      const key = `internal:${internalId}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      hits.push({
        key,
        kindLabel: 'FN',
        title: fnItem.name,
        subtitle: `${zone.title} · ${fnItem.purpose}`,
        zoneId: zone.id,
        internalCardId: internalId,
        preferredTab: 'functions',
      });
    }

    for (const tbl of blueprint.tables) {
      const colNames = tbl.columns.map((c) => `${c.name} ${c.desc}`).join(' ');
      const hay = `${tbl.name} ${tbl.location} ${tbl.purpose} ${colNames}`.toLowerCase();
      if (!hay.includes(cleanQuery)) {
        continue;
      }
      const internalId = `${zone.id}:table:${tbl.name}`;
      const key = `internal:${internalId}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      hits.push({
        key,
        kindLabel: 'TABLE',
        title: tbl.name,
        subtitle: `${zone.title} · ${tbl.location}`,
        zoneId: zone.id,
        internalCardId: internalId,
        preferredTab: 'tables',
      });
    }

    for (const typeSpec of blueprint.types) {
      const hay = `${typeSpec.name} ${typeSpec.filePath} ${typeSpec.purpose} ${typeSpec.keyFields.join(' ')}`
        .toLowerCase();
      if (!hay.includes(cleanQuery)) {
        continue;
      }
      const internalId = `${zone.id}:type:${typeSpec.name}`;
      const key = `internal:${internalId}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      hits.push({
        key,
        kindLabel: 'TYPE',
        title: typeSpec.name,
        subtitle: `${zone.title} · ${typeSpec.purpose}`,
        zoneId: zone.id,
        internalCardId: internalId,
        preferredTab: 'types',
      });
    }
  }

  return hits.slice(0, 36);
}

/**
 * 在节点真实回放字段表中按名称匹配 ER 字段对应的实时脱敏值。
 * @param liveValue 节点实时运行快照。
 * @param fieldName ER 表定义中的属性名。
 * @returns 匹配到的值（未命中返回 undefined）。
 */
function findMatchingLiveFieldValue(
  liveValue: types.ArchNodeLiveValue | undefined,
  fieldName: string,
): unknown {
  if (liveValue === undefined || typeof liveValue.fields !== 'object' || liveValue.fields === null) {
    return undefined;
  }
  if (Object.hasOwn(liveValue.fields, fieldName)) return liveValue.fields[fieldName];

  const cleanKey = fieldName.replace(/[[\]{}()]/gu, '').split('/')[0]?.trim() ?? '';
  if (cleanKey.length > 0 && Object.hasOwn(liveValue.fields, cleanKey)) {
    return liveValue.fields[cleanKey];
  }
  return undefined;
}

/**
 * 格式化节点右上角的真实回放命中徽标文案（如 `已命中 · 18ms` 或 `已命中 ×3`）。
 * @param data 节点渲染载荷。
 * @returns 徽标文本（未命中返回空串）。
 */
function formatNodeLiveBadge(data: causalData.CausalFlowNodeData): string {
  if (!data.isLiveHit) return '';

  const lv = data.liveValue;
  if (lv?.durationMs !== undefined && lv.durationMs > 0) return `已命中 · ${String(lv.durationMs)}ms`;
  if (lv?.hitCount !== undefined && lv.hitCount > 1) return `已命中 ×${String(lv.hitCount)}`;

  return '已命中';
}

/**
 * 构建自定义一级节点外层容器 CSS 类名与内联透明度/色板变量。
 * @param data 节点渲染载荷。
 * @returns 外层容器 className 与 CSSProperties。
 */
function getNodeWrapperPresentation(data: causalData.CausalFlowNodeData): {
  readonly className: string;
  readonly style: react.CSSProperties;
} {
  const classParts = ['jb-causal-node-wrap'];
  if (data.dimmed) {
    classParts.push('jb-causal-node-wrap--dimmed');
  }
  if (data.isSelected) {
    classParts.push('jb-causal-node-wrap--selected');
  }
  if (data.isSearchMatch) {
    classParts.push('jb-causal-node-wrap--search');
  }
  if (data.isLiveHit) {
    classParts.push('jb-causal-node-wrap--live-hit');
  }

  const style = {
    opacity: data.opacity,
    '--node-color': data.chainColor,
    '--node-soft': data.chainSoftBg,
    '--zone-color': data.zoneSpec.color,
  } as react.CSSProperties;

  return { className: classParts.join(' '), style };
}

/**
 * 构建二级内部卡片外层容器 CSS 类名与内联样式变量。
 * @param data 二级内部卡片渲染载荷。
 * @returns 外层容器 className 与 CSSProperties。
 */
function getInternalWrapperPresentation(data: causalData.InternalCardFlowData): {
  readonly className: string;
  readonly style: react.CSSProperties;
} {
  const classParts = ['jb-causal-node-wrap'];
  if (data.dimmed) {
    classParts.push('jb-causal-node-wrap--dimmed');
  }
  if (data.isSelected) {
    classParts.push('jb-causal-node-wrap--selected');
  }
  if (data.isSearchMatch) {
    classParts.push('jb-causal-node-wrap--search');
  }
  if (data.isLiveHit) {
    classParts.push('jb-causal-node-wrap--live-hit');
  }

  const style = {
    opacity: data.opacity,
    '--card-color': data.card.color,
    '--card-soft': data.card.softBg,
    '--node-color': data.card.color,
  } as react.CSSProperties;

  return { className: classParts.join(' '), style };
}

/**
 * 渲染自定义节点通用四向连接桩（左入/右出 + 跨区及闭环用的顶入/底出底入）。
 * @returns React Handle 集合。
 */
function CausalNodeHandles(): react.ReactElement {
  return (
    <>
      <xyflow.Handle type="target" position={xyflow.Position.Left} className="jb-causal-node-handle" />
      <xyflow.Handle
        id="left-out"
        type="source"
        position={xyflow.Position.Left}
        className="jb-causal-node-handle"
      />
      <xyflow.Handle type="source" position={xyflow.Position.Right} className="jb-causal-node-handle" />
      <xyflow.Handle
        id="right-in"
        type="target"
        position={xyflow.Position.Right}
        className="jb-causal-node-handle"
      />
      <xyflow.Handle
        id="top-in"
        type="target"
        position={xyflow.Position.Top}
        className="jb-causal-node-handle"
      />
      <xyflow.Handle
        id="bottom-out"
        type="source"
        position={xyflow.Position.Bottom}
        style={{ left: '54%' }}
        className="jb-causal-node-handle"
      />
      <xyflow.Handle
        id="bottom-in"
        type="target"
        position={xyflow.Position.Bottom}
        style={{ left: '46%' }}
        className="jb-causal-node-handle"
      />
    </>
  );
}

/**
 * 画布底层分区容器节点：支持一键查看右侧汇总详单，或直接点击「进入内部画布 ↗」钻入函数级内部拓扑。
 * @param props React Flow 分区节点属性。
 * @returns 分区大区线框容器 JSX。
 */
function ZoneBackgroundNode(props: xyflow.NodeProps): react.ReactElement {
  const data = props.data as causalData.CausalFlowZoneData;
  const onSelectZone = react.useContext(ZoneSelectContext);
  const onDrillZone = react.useContext(ZoneDrillContext);
  const { zone } = data;

  const classParts = ['jb-causal-zone'];
  if (data.isSelected) {
    classParts.push('jb-causal-zone--selected');
  }
  if (data.dimmed) {
    classParts.push('jb-causal-zone--dimmed');
  }

  return (
    <div
      className={classParts.join(' ')}
      data-zone-id={zone.id}
      style={
        {
          width: zone.bounds.width,
          height: zone.bounds.height,
          '--zone-color': zone.color,
          '--zone-soft': zone.softBg,
        } as react.CSSProperties
      }
    >
      <div className="jb-causal-zone__header nodrag nopan">
        <button
          type="button"
          className="jb-causal-zone__main-btn"
          title={`点击打开「${zone.title}」函数/表/类型右侧汇总详单（双击进入内部画布）`}
          onClick={(ev) => {
            ev.stopPropagation();
            onSelectZone(zone.id);
          }}
          onDoubleClick={(ev) => {
            ev.stopPropagation();
            onDrillZone(zone.id);
          }}
        >
          <span className="jb-causal-zone__dot" aria-hidden="true" />
          <span className="jb-causal-zone__title">{zone.title}</span>
          <span className="jb-causal-zone__dir">{zone.dirPath}</span>
          <span className="jb-causal-zone__count">{String(data.nodeCount)} 节点</span>
          {data.liveHitCount > 0 && (
            <span className="jb-causal-zone__hit-badge">命中 {String(data.liveHitCount)}</span>
          )}
          {data.pendingNoteCount > 0 && (
            <span className="jb-causal-zone__req-badge">{String(data.pendingNoteCount)} 需求</span>
          )}
          <span className="jb-causal-zone__open-hint">点开详单</span>
        </button>
        <button
          type="button"
          className="jb-causal-zone__drill-btn"
          title={`钻入「${zone.title}」内部函数级画布`}
          onClick={(ev) => {
            ev.stopPropagation();
            onDrillZone(zone.id);
          }}
        >
          <span>进入内部画布 ↗</span>
        </button>
      </div>
    </div>
  );
}

/**
 * 二级插件内部画布子分区线框容器。
 * @param props React Flow 子分区节点属性。
 * @returns 子分区底框容器 JSX。
 */
function InternalSubZoneNode(props: xyflow.NodeProps): react.ReactElement {
  const data = props.data as causalData.InternalSubZoneFlowData;
  const { subZone } = data;

  return (
    <div
      className="jb-causal-internal-subzone"
      data-subzone-id={subZone.id}
      style={
        {
          width: subZone.bounds.width,
          height: subZone.bounds.height,
          '--subzone-color': subZone.color,
          '--subzone-soft': subZone.softBg,
        } as react.CSSProperties
      }
    >
      <div className="jb-causal-internal-subzone__header">
        <span className="jb-causal-internal-subzone__dot" aria-hidden="true" />
        <span>{subZone.title}</span>
        <span className="jb-causal-internal-subzone__sub">{subZone.subtitle}</span>
      </div>
    </div>
  );
}

/**
 * 二级内部画布统一实体卡片（精确呈现 FN / TABLE / TYPE / PORT 四类源码资产）。
 * @param props React Flow 卡片节点属性。
 * @returns 二级画布实体卡片 JSX。
 */
function InternalCardNode(props: xyflow.NodeProps): react.ReactElement {
  const data = props.data as causalData.InternalCardFlowData;
  const { card } = data;
  const pres = getInternalWrapperPresentation(data);
  const roleLabel = RELATION_ROLE_LABEL[data.relationRole];

  return (
    <div
      className={pres.className}
      style={pres.style}
      data-internal-kind={card.kind}
      data-node-id={card.id}
    >
      <CausalNodeHandles />
      {roleLabel.length > 0 && <span className="jb-causal-node-role-tag">{roleLabel}</span>}
      {roleLabel.length === 0 && data.isLiveHit && (
        <span className="jb-causal-node-live-tag">{data.liveBadgeText}</span>
      )}
      {roleLabel.length === 0 && !data.isLiveHit && data.pendingReqCount > 0 && (
        <span className="jb-causal-zone__req-badge jb-causal-node-role-tag">
          {String(data.pendingReqCount)} 需求
        </span>
      )}
      <div className={`jb-causal-internal-card jb-causal-internal-card--${card.kind}`}>
        <div className="jb-causal-internal-card__head">
          <span className="jb-causal-node-mono-badge">{card.badgeLabel}</span>
          <span className="jb-causal-node-file" title={card.filePath}>
            {getCompactFileLabel(card.filePath)}
          </span>
        </div>
        <div className="jb-causal-internal-card__title" title={card.title}>
          {card.title}
        </div>
        <div className="jb-causal-internal-card__symbol" title={card.symbolName}>
          {card.symbolName}
        </div>
        <div className="jb-causal-internal-card__desc" title={card.summary}>
          {card.summary}
        </div>
        <div className="jb-causal-internal-card__io" title={card.signatureOrHint}>
          {card.ioHint}
        </div>
      </div>
    </div>
  );
}

/**
 * 节点类型一：ER 图式 TS 数据结构表卡片（表头显示中文主标 + 英文接口副标，表体逐行展示属性/类型/作用及实时脱敏值）。
 * @param props React Flow 节点属性。
 * @returns ER 数据结构表节点 JSX。
 */
function VariableNodeCard(props: xyflow.NodeProps): react.ReactElement {
  const data = props.data as causalData.CausalFlowNodeData;
  const { archNode } = data;
  const kindMeta = causalData.getNodeKindMeta('variable');
  const pres = getNodeWrapperPresentation(data);
  const activeWalkthrough = react.useContext(WalkthroughActiveContext);
  const isWalkthroughTarget = activeWalkthrough?.nodeId === archNode.id;
  const roleLabel = RELATION_ROLE_LABEL[data.relationRole];
  const liveBadge = formatNodeLiveBadge(data);

  let wrapperClass = pres.className;
  if (isWalkthroughTarget) {
    wrapperClass = `${pres.className} jb-causal-node-wrap--walkthrough`;
  }

  return (
    <div className={wrapperClass} style={pres.style} data-node-kind="variable" data-node-id={archNode.id}>
      <CausalNodeHandles />
      {isWalkthroughTarget && activeWalkthrough !== undefined && (
        <span className="jb-causal-node-step-tag">STEP {String(activeWalkthrough.stepNumber)}</span>
      )}
      {roleLabel.length > 0 && <span className="jb-causal-node-role-tag">{roleLabel}</span>}
      {roleLabel.length === 0 && liveBadge.length > 0 && (
        <span className="jb-causal-node-live-tag">{liveBadge}</span>
      )}
      <div className="jb-causal-node-var jb-causal-er">
        <div className="jb-causal-er__head">
          <div className="jb-causal-er__head-top">
            <span className="jb-causal-node-mono-badge">{kindMeta.shortBadge}</span>
            <span className="jb-causal-node-file" title={archNode.filePath}>
              {getCompactFileLabel(archNode.filePath)}
            </span>
          </div>
          <div className="jb-causal-node-title">{archNode.title}</div>
          <div className="jb-causal-node-subtitle" title={archNode.symbolName}>
            {archNode.symbolName}
          </div>
        </div>
        <div className="jb-causal-er__body">
          {archNode.structuredFields.slice(0, 4).map((fieldSpec) => {
            const matchedVal = findMatchingLiveFieldValue(data.liveValue, fieldSpec.name);
            const hasLiveVal = matchedVal !== undefined;
            let rowClass = 'jb-causal-er__row';
            if (hasLiveVal) {
              rowClass = 'jb-causal-er__row jb-causal-er__row--live';
            }
            return (
              <div
                key={fieldSpec.name}
                className={rowClass}
                title={`${fieldSpec.name}: ${fieldSpec.type} — ${fieldSpec.desc}`}
              >
                <span className="jb-causal-er__col-name">{fieldSpec.name}</span>
                {hasLiveVal && (
                  <span className="jb-causal-er__col-live">
                    {causalData.formatLiveFieldPreview(matchedVal)}
                  </span>
                )}
                {!hasLiveVal && (
                  <span className="jb-causal-er__col-type">{fieldSpec.type}</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * 节点类型二：功能 / 处理模块（带实心左侧色条的模块卡片，突出大白话中文主标 + 英文源码名副标）。
 * @param props React Flow 节点属性。
 * @returns 函数处理模块节点 JSX。
 */
function FunctionNodeCard(props: xyflow.NodeProps): react.ReactElement {
  const data = props.data as causalData.CausalFlowNodeData;
  const { archNode } = data;
  const kindMeta = causalData.getNodeKindMeta('function');
  const pres = getNodeWrapperPresentation(data);
  const activeWalkthrough = react.useContext(WalkthroughActiveContext);
  const isWalkthroughTarget = activeWalkthrough?.nodeId === archNode.id;
  const roleLabel = RELATION_ROLE_LABEL[data.relationRole];
  const liveBadge = formatNodeLiveBadge(data);
  const fileShort = getCompactFileLabel(archNode.filePath);

  let wrapperClass = pres.className;
  if (isWalkthroughTarget) {
    wrapperClass = `${pres.className} jb-causal-node-wrap--walkthrough`;
  }

  return (
    <div className={wrapperClass} style={pres.style} data-node-kind="function" data-node-id={archNode.id}>
      <CausalNodeHandles />
      {isWalkthroughTarget && activeWalkthrough !== undefined && (
        <span className="jb-causal-node-step-tag">STEP {String(activeWalkthrough.stepNumber)}</span>
      )}
      {roleLabel.length > 0 && <span className="jb-causal-node-role-tag">{roleLabel}</span>}
      {roleLabel.length === 0 && liveBadge.length > 0 && (
        <span className="jb-causal-node-live-tag">{liveBadge}</span>
      )}
      <div className="jb-causal-node-fn">
        <div className="jb-causal-node-fn__head">
          <span className="jb-causal-node-mono-badge">{kindMeta.shortBadge}</span>
          <span className="jb-causal-node-file" title={archNode.filePath}>
            {fileShort}
          </span>
        </div>
        <div className="jb-causal-node-title">{archNode.title}</div>
        <div className="jb-causal-node-subtitle" title={archNode.symbolName}>
          {archNode.symbolName}
        </div>
        <div className="jb-causal-node-fn__desc">{archNode.summary}</div>
      </div>
    </div>
  );
}

/**
 * 节点类型三：独立事件块（45° 旋转菱形边框 + 内部水平正字中文主标与事件副标）。
 * @param props React Flow 节点属性。
 * @returns 菱形事件节点 JSX。
 */
function EventDiamondNode(props: xyflow.NodeProps): react.ReactElement {
  const data = props.data as causalData.CausalFlowNodeData;
  const { archNode } = data;
  const kindMeta = causalData.getNodeKindMeta('event');
  const pres = getNodeWrapperPresentation(data);
  const activeWalkthrough = react.useContext(WalkthroughActiveContext);
  const isWalkthroughTarget = activeWalkthrough?.nodeId === archNode.id;
  const roleLabel = RELATION_ROLE_LABEL[data.relationRole];
  const liveBadge = formatNodeLiveBadge(data);

  let wrapperClass = pres.className;
  if (isWalkthroughTarget) {
    wrapperClass = `${pres.className} jb-causal-node-wrap--walkthrough`;
  }

  return (
    <div className={wrapperClass} style={pres.style} data-node-kind="event" data-node-id={archNode.id}>
      <CausalNodeHandles />
      {isWalkthroughTarget && activeWalkthrough !== undefined && (
        <span className="jb-causal-node-step-tag">STEP {String(activeWalkthrough.stepNumber)}</span>
      )}
      {roleLabel.length > 0 && <span className="jb-causal-node-role-tag">{roleLabel}</span>}
      {roleLabel.length === 0 && liveBadge.length > 0 && (
        <span className="jb-causal-node-live-tag">{liveBadge}</span>
      )}
      <div className="jb-causal-node-event">
        <div className="jb-causal-node-event__diamond" aria-hidden="true" />
        <div className="jb-causal-node-event__content">
          <span className="jb-causal-node-mono-badge">{kindMeta.shortBadge}</span>
          <div className="jb-causal-node-event__name">{archNode.title}</div>
          <div className="jb-causal-node-event__file" title={archNode.symbolName}>
            {archNode.symbolName}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 通用无遮挡胶囊连线渲染器（一级全景边与二级内部边共用视觉规范，消除重复组件逻辑）。
 * @param input 单对象入参（边唯一 ID、SVG 路径、标签位置及样式属性）。
 * @returns BaseEdge 与 EdgeLabelRenderer 组合 JSX。
 */
function renderOrthogonalLabeledEdge(input: {
  readonly id: string;
  readonly path: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly markerEnd?: string;
  readonly strokeColor: string;
  readonly strokeWidth: number;
  readonly strokeDasharray?: string;
  readonly opacity: number;
  readonly labelText: string;
  readonly labelClassName: string;
  readonly isLoop?: boolean;
  readonly onClickLabel: () => void;
}): react.ReactElement {
  return (
    <>
      <xyflow.BaseEdge
        id={input.id}
        path={input.path}
        markerEnd={input.markerEnd}
        interactionWidth={22}
        style={{
          stroke: input.strokeColor,
          strokeWidth: input.strokeWidth,
          strokeDasharray: input.strokeDasharray,
          opacity: input.opacity,
          transition: 'opacity 0.2s ease, stroke-width 0.16s ease',
        }}
      />
      <xyflow.EdgeLabelRenderer>
        <div
          className="jb-causal-edge-label-wrap nodrag nopan"
          style={{
            transform:
              `translate(-50%, -50%) translate(${String(input.labelX)}px, ${String(input.labelY)}px)`,
            opacity: input.opacity,
          }}
        >
          <button
            type="button"
            className={input.labelClassName}
            style={{ '--edge-color': input.strokeColor } as react.CSSProperties}
            onClick={(ev) => {
              ev.stopPropagation();
              input.onClickLabel();
            }}
          >
            {input.isLoop === true && <antdIcons.SyncOutlined />}
            <span>{input.labelText}</span>
          </button>
        </div>
      </xyflow.EdgeLabelRenderer>
    </>
  );
}

/**
 * 一级全景自定义因果连线组件。
 * @param props React Flow 连线属性。
 * @returns 因果边与悬浮标签 JSX。
 */
function CausalFlowEdge(props: xyflow.EdgeProps): react.ReactElement {
  const data = props.data as causalData.CausalFlowEdgeData;
  const onSelectEdge = react.useContext(EdgeSelectContext);

  const edgeGeom = causalData.computeCausalEdgeGeometry({
    archEdge: data.archEdge,
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    targetX: props.targetX,
    targetY: props.targetY,
  });

  let strokeWidth = 1.65;
  if (data.highlighted || data.isLiveHit) {
    strokeWidth = 2.55;
  }
  if (data.isSelected) {
    strokeWidth = 3.2;
  }

  let strokeDasharray: string | undefined;
  if (data.isCrossChain && !data.highlighted) {
    strokeDasharray = '5 5';
  }

  const labelClasses = ['jb-causal-edge-label'];
  if (data.isLiveHit) {
    labelClasses.push('jb-causal-edge-label--live');
  }
  if (data.isSelected) {
    labelClasses.push('jb-causal-edge-label--selected');
  }
  if (data.isCrossChain && !data.highlighted && !data.isSelected) {
    labelClasses.push('jb-causal-edge-label--subtle');
  }

  return renderOrthogonalLabeledEdge({
    id: props.id,
    path: edgeGeom.path,
    labelX: edgeGeom.labelX,
    labelY: edgeGeom.labelY,
    markerEnd: props.markerEnd,
    strokeColor: data.strokeColor,
    strokeWidth,
    strokeDasharray,
    opacity: data.opacity,
    labelText: data.archEdge.label,
    labelClassName: labelClasses.join(' '),
    isLoop: data.isLoopEdge,
    onClickLabel: () => onSelectEdge(props.id),
  });
}

/**
 * 二级插件内部画布连线组件（展示函数调用链、表读写与跨区端口连接）。
 * @param props React Flow 连线属性。
 * @returns 内部因果边与标签 JSX。
 */
function InternalFlowEdge(props: xyflow.EdgeProps): react.ReactElement {
  const data = props.data as causalData.InternalEdgeFlowData;
  const onSelectEdge = react.useContext(EdgeSelectContext);

  const edgeGeom = causalData.computeInternalEdgeGeometry({
    edge: data.edge,
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    targetX: props.targetX,
    targetY: props.targetY,
  });

  let strokeWidth = 1.65;
  if (data.highlighted) {
    strokeWidth = 2.6;
  }
  if (data.isSelected) {
    strokeWidth = 3.2;
  }

  let strokeDasharray: string | undefined;
  if (data.edge.isDataAccess === true || data.edge.isCrossPort === true) {
    strokeDasharray = '5 4';
  }

  const labelClasses = ['jb-causal-edge-label'];
  if (data.isSelected) {
    labelClasses.push('jb-causal-edge-label--selected');
  }

  return renderOrthogonalLabeledEdge({
    id: props.id,
    path: edgeGeom.path,
    labelX: edgeGeom.labelX,
    labelY: edgeGeom.labelY,
    markerEnd: props.markerEnd,
    strokeColor: data.strokeColor,
    strokeWidth,
    strokeDasharray,
    opacity: data.opacity,
    labelText: data.edge.label,
    labelClassName: labelClasses.join(' '),
    onClickLabel: () => onSelectEdge(props.id),
  });
}

/** 静态冻结的节点类型映射表（同时覆盖一级 8 分区总览节点与二级插件内部函数画布节点）。 */
const CAUSAL_NODE_TYPES: xyflow.NodeTypes = {
  zone: react.memo(ZoneBackgroundNode),
  variable: react.memo(VariableNodeCard),
  function: react.memo(FunctionNodeCard),
  event: react.memo(EventDiamondNode),
  internalSubzone: react.memo(InternalSubZoneNode),
  internalCard: react.memo(InternalCardNode),
};

/** 静态冻结的连线类型映射表（避免渲染周期重建）。 */
const CAUSAL_EDGE_TYPES: xyflow.EdgeTypes = {
  causal: react.memo(CausalFlowEdge),
  internalEdge: react.memo(InternalFlowEdge),
};

/**
 * 根据概览节点 ID 查找所属分步导览链与步序索引（供详情抽屉一键切入分步导览）。
 * @param nodeId 概览画布节点 ID。
 * @returns 匹配的链路 ID 与 0 基步序；未命中返回 undefined。
 */
function findWalkthroughMatchForNode(
  nodeId: string,
): { readonly chainId: causalData.CausalChainId; readonly stepIndex: number } | undefined {
  for (const chain of causalData.CAUSAL_CHAINS) {
    const steps = walkthrough.getWalkthroughSteps(chain.id);
    const idx = steps.findIndex((item) => item.nodeId === nodeId);
    if (idx >= 0) return { chainId: chain.id, stepIndex: idx };
  }
  return undefined;
}

/**
 * 判断键盘事件目标是否处于输入框或下拉选择器内部，防止拦截用户正常打字方向键。
 * @param target 键盘事件 DOM 目标。
 * @returns 处于输入态返回 true。
 */
function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;

  return target.closest('input, textarea, select, [contenteditable="true"], .ant-select') !== null;
}

/**
 * 内部画布控制器：封装 useReactFlow 实例与即梦风悬浮缩放控制台/可选 MiniMap。
 * @param props 画布内部状态与回调。
 * @returns React Flow 全屏画布及底部缩放控制栏 JSX。
 */
function CausalFlowCanvas(props: {
  readonly active: boolean;
  readonly viewKey: string;
  readonly nodes: xyflow.Node[];
  readonly edges: xyflow.Edge[];
  readonly activeChainId: causalData.CausalChainFilterId;
  readonly focusNonce: number;
  readonly focusNodeIds: readonly string[];
  readonly showMiniMap: boolean;
  readonly overlaysHidden: boolean;
  readonly rightDrawerOffsetPx: number;
  readonly walkthroughBottomReservePx: number;
  readonly activeWalkthroughTarget?: { readonly nodeId: string; readonly stepNumber: number };
  readonly onToggleMiniMap: () => void;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onSelectEdge: (edgeId: string) => void;
  readonly onSelectZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onDrillZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onClearSelection: () => void;
  readonly onResetViewport: () => void;
}): react.ReactElement {
  const reactFlow = xyflow.useReactFlow();
  const wrapRef = react.useRef<HTMLDivElement | null>(null);
  const focusNodeIdsRef = react.useRef<readonly string[]>(props.focusNodeIds);
  focusNodeIdsRef.current = props.focusNodeIds;
  const rightOffsetRef = react.useRef<number>(props.rightDrawerOffsetPx);
  rightOffsetRef.current = props.rightDrawerOffsetPx;
  const bottomReserveRef = react.useRef<number>(props.walkthroughBottomReservePx);
  bottomReserveRef.current = props.walkthroughBottomReservePx;
  const [zoomPercent, setZoomPercent] = react.useState<number>(68);

  xyflow.useOnViewportChange({
    onChange: (viewport) => {
      const nextPct = Math.round(viewport.zoom * 100);
      setZoomPercent(nextPct);
    },
  });

  react.useEffect(() => {
    if (!props.active) return;

    const timerId = window.setTimeout(() => {
      const targetIds = focusNodeIdsRef.current;
      const fitNodes = targetIds.map((id) => ({ id }));
      if (fitNodes.length === 0) {
        void reactFlow.fitView({ padding: 0.08, duration: 380, maxZoom: 0.92 });
        return;
      }

      if (fitNodes.length === 1 && targetIds[0]?.startsWith('zone-') !== true) {
        const containerEl = wrapRef.current;
        const singleNode = reactFlow.getNode(targetIds[0]!);
        const canOffsetCenter =
          containerEl !== null
          && singleNode !== undefined
          && containerEl.clientWidth > 420
          && containerEl.clientHeight > 320;
        if (canOffsetCenter) {
          let nodeW = singleNode.measured?.width ?? 256;
          let nodeH = singleNode.measured?.height ?? 140;
          if (singleNode.type === 'event') {
            nodeW = singleNode.measured?.width ?? 172;
            nodeH = singleNode.measured?.height ?? 152;
          }
          const leftClear = 68;
          const rightClear = rightOffsetRef.current + 18;
          const topClear = 68;
          const bottomClear = Math.max(58, bottomReserveRef.current);
          const availW = Math.max(240, containerEl.clientWidth - leftClear - rightClear);
          const availH = Math.max(200, containerEl.clientHeight - topClear - bottomClear);
          const fitScale = Math.min(availW / (nodeW * 1.9), availH / (nodeH * 1.9));
          const targetZoom = Math.max(0.72, Math.min(1.06, fitScale));
          const nodeCenterX = singleNode.position.x + nodeW / 2;
          const nodeCenterY = singleNode.position.y + nodeH / 2;
          const centerX = nodeCenterX + (rightClear - leftClear) / (2 * targetZoom);
          const centerY = nodeCenterY + (bottomClear - topClear) / (2 * targetZoom);
          void reactFlow.setCenter(centerX, centerY, { zoom: targetZoom, duration: 420 });
          return;
        }
      }

      let maxZoom = 1.05;
      let padding = 0.22;
      if (fitNodes.length === 1 && targetIds[0]?.startsWith('zone-') === true) {
        maxZoom = 1.12;
        padding = 0.16;
      }
      if (fitNodes.length === 1 && targetIds[0]?.startsWith('zone-') !== true) {
        maxZoom = 1.08;
        padding = 0.68;
      }
      if (fitNodes.length >= 16) {
        maxZoom = 0.92;
        padding = 0.08;
      }
      void reactFlow.fitView({ nodes: fitNodes, padding, duration: 420, maxZoom });
    }, 60);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [props.active, props.viewKey, props.activeChainId, props.focusNonce, reactFlow]);

  let minimapClassName = 'jb-causal-minimap';
  if (props.rightDrawerOffsetPx > 0) {
    minimapClassName = 'jb-causal-minimap jb-causal-minimap--shifted';
  }

  let minimapBtnClass = 'jb-causal-zoom-bar__action';
  if (props.showMiniMap) {
    minimapBtnClass = 'jb-causal-zoom-bar__action jb-causal-zoom-bar__action--active';
  }

  return (
    <div
      ref={wrapRef}
      className="jb-causal-canvas-wrap"
      style={
        {
          width: '100%',
          height: '100%',
          '--drawer-offset': `${String(props.rightDrawerOffsetPx)}px`,
        } as react.CSSProperties
      }
    >
      <WalkthroughActiveContext.Provider value={props.activeWalkthroughTarget}>
        <ZoneDrillContext.Provider value={props.onDrillZone}>
          <ZoneSelectContext.Provider value={props.onSelectZone}>
            <EdgeSelectContext.Provider value={props.onSelectEdge}>
              <xyflow.ReactFlow
                nodes={props.nodes}
                edges={props.edges}
                nodeTypes={CAUSAL_NODE_TYPES}
                edgeTypes={CAUSAL_EDGE_TYPES}
                nodesDraggable={false}
                nodesConnectable={false}
                elementsSelectable={true}
                zoomOnScroll={true}
                panOnScroll={false}
                panOnDrag={true}
                minZoom={0.18}
                maxZoom={2.2}
                fitView={true}
                fitViewOptions={{ padding: 0.08, maxZoom: 0.92 }}
                proOptions={{ hideAttribution: true }}
                onNodeClick={(_ev, node) => {
                  if (node.type === 'zone' || node.type === 'internalSubzone') return;

                  props.onSelectNode(node.id);
                }}
                onEdgeClick={(_ev, edge) => props.onSelectEdge(edge.id)}
                onPaneClick={props.onClearSelection}
              >
                <xyflow.Background variant={xyflow.BackgroundVariant.Dots} gap={24} size={1.25} />
                {props.showMiniMap && (
                  <xyflow.MiniMap
                    className={minimapClassName}
                    position="bottom-right"
                    pannable={true}
                    zoomable={true}
                    nodeColor={(node) => {
                      if (node.type === 'zone') {
                        const zoneData = node.data as causalData.CausalFlowZoneData | undefined;
                        return zoneData?.zone.softBg ?? 'rgba(128, 140, 160, 0.08)';
                      }
                      if (node.type === 'internalSubzone') {
                        const subData = node.data as causalData.InternalSubZoneFlowData | undefined;
                        return subData?.subZone.softBg ?? 'rgba(20, 184, 166, 0.08)';
                      }
                      if (node.type === 'internalCard') {
                        const cardData = node.data as causalData.InternalCardFlowData | undefined;
                        if (cardData === undefined) return '#64748b';
                        if (cardData.isLiveHit) return '#10b981';
                        if (cardData.dimmed) return 'rgba(128, 140, 160, 0.25)';

                        return cardData.card.color;
                      }
                      const nodeData = node.data as causalData.CausalFlowNodeData | undefined;
                      if (nodeData === undefined) return '#64748b';
                      if (nodeData.isLiveHit) return '#10b981';
                      if (nodeData.dimmed) return 'rgba(128, 140, 160, 0.25)';

                      return nodeData.chainColor;
                    }}
                  />
                )}
              </xyflow.ReactFlow>
            </EdgeSelectContext.Provider>
          </ZoneSelectContext.Provider>
        </ZoneDrillContext.Provider>
      </WalkthroughActiveContext.Provider>

      {!props.overlaysHidden && (
        <div className="jb-causal-zoom-bar" role="toolbar" aria-label="画布缩放与全景控制">
          <button
            type="button"
            className="jb-causal-zoom-bar__btn"
            title="缩小画布"
            aria-label="缩小画布"
            onClick={() => void reactFlow.zoomOut({ duration: 160 })}
          >
            <antdIcons.MinusOutlined />
          </button>
          <button
            type="button"
            className="jb-causal-zoom-bar__pct"
            title="点击恢复 100% 原始比例"
            onClick={() => void reactFlow.zoomTo(1, { duration: 220 })}
          >
            {String(zoomPercent)}%
          </button>
          <button
            type="button"
            className="jb-causal-zoom-bar__btn"
            title="放大画布"
            aria-label="放大画布"
            onClick={() => void reactFlow.zoomIn({ duration: 160 })}
          >
            <antdIcons.PlusOutlined />
          </button>
          <span className="jb-causal-zoom-bar__sep" aria-hidden="true" />
          <button
            type="button"
            className="jb-causal-zoom-bar__action"
            title="全景居中复位"
            onClick={props.onResetViewport}
          >
            <antdIcons.CompressOutlined />
            <span>全景复位</span>
          </button>
          <button
            type="button"
            className={minimapBtnClass}
            title="开关右下角缩略小地图"
            onClick={props.onToggleMiniMap}
          >
            <antdIcons.BorderOuterOutlined />
            <span>小地图</span>
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 格式化时间文本供检查器展示回放时间。
 * @param timestampMs 毫秒时间戳。
 * @returns 本地时间字符串。
 */
function formatInspectorTime(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const yyyy = String(dt.getFullYear());
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * 详情检查器顶部卡片：「本次运行真实值」键值透视、运行时基础参数叠加与完整原始 JSON 折叠。
 * @param props 选中节点、当前回放记录与节点实时值。
 * @returns 实时变量检查器卡片 JSX。
 */
function LiveNodeValuesCard(props: {
  readonly nodeId: string;
  readonly activeSnapshot: types.ArchSnapshotRecord;
  readonly liveValue: types.ArchNodeLiveValue | undefined;
}): react.ReactElement {
  const { activeSnapshot, liveValue } = props;
  let hitNodeIds: readonly string[] = [];
  if (Array.isArray(activeSnapshot.hitNodeIds)) {
    hitNodeIds = activeSnapshot.hitNodeIds;
  }
  const isHit = hitNodeIds.includes(props.nodeId);
  let safeFields: Readonly<Record<string, unknown>> | undefined;
  if (liveValue !== undefined && typeof liveValue.fields === 'object' && liveValue.fields !== null) {
    safeFields = liveValue.fields;
  }
  let fieldEntries: readonly [string, unknown][] = [];
  let rawArgCount: number | undefined;
  if (safeFields !== undefined) {
    const filtered: [string, unknown][] = [];
    for (const [k, v] of Object.entries(safeFields)) {
      if (k === 'rawCount' && typeof v === 'number') {
        rawArgCount = v;
        continue;
      }
      filtered.push([k, v]);
    }
    fieldEntries = filtered;
  }
  const runtimeBase = activeSnapshot.runtimeBase;

  let hitTagColor = 'default';
  let hitTagText = '本次未经过此节点';
  if (isHit) {
    hitTagColor = 'success';
    hitTagText = '本次运行已命中';
  }
  if (!isHit && liveValue?.status === 'runtime_base') {
    hitTagColor = 'processing';
    hitTagText = '叠加运行时基础参数';
  }

  return (
    <div className="jb-causal-inspector-card jb-causal-live-card">
      <div className="jb-causal-panel-head">
        <span className="jb-causal-panel-head__title">本次运行真实值</span>
        <antd.Tag color={hitTagColor} style={{ marginInlineEnd: 0 }}>
          {hitTagText}
        </antd.Tag>
      </div>

      <div className="jb-causal-live-meta jb-causal-inspector-selectable">
        <span>{activeSnapshot.label}</span>
        <span>{formatInspectorTime(activeSnapshot.timestamp)}</span>
        {rawArgCount !== undefined && <span>原始参数共 {String(rawArgCount)} 项</span>}
        {liveValue?.durationMs !== undefined && liveValue.durationMs > 0 && (
          <span>耗时 {String(liveValue.durationMs)}ms</span>
        )}
        {liveValue?.hitCount !== undefined && liveValue.hitCount > 0 && (
          <span>触发 {String(liveValue.hitCount)} 次</span>
        )}
      </div>

      {fieldEntries.length > 0 && (
        <div className="jb-causal-live-kv-list">
          {fieldEntries.map(([fieldKey, fieldVal]) => (
            <div key={fieldKey} className="jb-causal-live-kv-row jb-causal-inspector-selectable">
              <span className="jb-causal-live-kv-row__key">{fieldKey}</span>
              <span className="jb-causal-live-kv-row__val">{formatFieldValueText(fieldVal)}</span>
            </div>
          ))}
        </div>
      )}

      {fieldEntries.length === 0 && (
        <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
          该节点在本次回放中没有独立变量采样，下方可查看叠加的运行时基础参数或静态字段定义。
        </span>
      )}

      {runtimeBase !== undefined && (
        <div className="jb-causal-live-base jb-causal-inspector-selectable">
          <span className="jb-causal-inspector-label">叠加运行时基础参数</span>
          <div className="jb-causal-live-base__chips">
            <span>v{runtimeBase.version}</span>
            <span>
              {runtimeBase.host}:{String(runtimeBase.port)}
            </span>
            <span>{runtimeBase.dataDirName}</span>
            <span>{String(runtimeBase.pluginCount)} 插件</span>
            <span>{String(runtimeBase.botCount)} Bot</span>
            <span>mode={runtimeBase.recordMode}</span>
          </div>
        </div>
      )}

      {liveValue?.raw !== undefined && (
        <details className="jb-causal-live-raw">
          <summary>查看完整原始 JSON</summary>
          <pre className="jb-causal-inspector-selectable">{JSON.stringify(liveValue.raw, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}

/** 插件契约架构分层 Tag 颜色查表（遵循 JM003 禁 switch）。 */
const CONTRACT_LAYER_TAG_COLOR: Readonly<Record<string, string>> = {
  L0: 'geekblue',
  L1: 'gold',
  L2: 'cyan',
  L3: 'purple',
  L4: 'blue',
  ext: 'magenta',
  test: 'default',
  lib: 'default',
};

/** 8 大架构分区与后端内置插件名的默认映射表（供无单一源码前缀时匹配契约）。 */
const ZONE_DEFAULT_PLUGIN_NAMES: Readonly<Record<causalData.ArchZoneId, readonly string[]>> = {
  core: ['db', 'auth', 'security-gate', 'programs', 'jev-decision', 'peer-node', 'playground', 'mock-echo'],
  feishu: ['feishu'],
  'agent-core': ['agent-core'],
  collab: ['collab'],
  ctlist: ['ctlist'],
  'memory-kb': ['memory'],
  'runtime-tools': ['runtime-tools'],
  'trace-web': ['trace', 'web-api'],
};

/** 从源码路径提取 `src/plugins/<name>/` 插件标识正则。 */
const PLUGIN_PATH_EXTRACT_RE = /^src\/plugins\/([^/]+)\//u;

/**
 * 解析当前画布节点或分区关联的后端插件名称列表（优先精准匹配源码目录，再回落分区映射）。
 * @param input 节点 ID、源码路径、分区 ID 与后端全量契约映射。
 * @returns 命中有契约的插件名称列表（去重保序）。
 */
function resolveTargetPluginNames(input: {
  readonly nodeId?: string;
  readonly filePath?: string;
  readonly zoneId?: causalData.ArchZoneId;
  readonly pluginContracts: Readonly<Record<string, types.PluginContractSnapshot>>;
  readonly plugins: readonly types.ArchPluginSummary[];
}): readonly string[] {
  const result: string[] = [];
  const pushIfContracted = (pluginName: string): void => {
    if (pluginName.length === 0 || result.includes(pluginName)) return;
    if (!Object.hasOwn(input.pluginContracts, pluginName)) return;

    result.push(pluginName);
  };

  if (input.nodeId === 'boot-load-plugins') {
    for (const item of input.plugins) {
      pushIfContracted(item.name);
    }
    for (const nameKey of Object.keys(input.pluginContracts)) {
      pushIfContracted(nameKey);
    }
    return result;
  }

  if (input.filePath !== undefined && input.filePath.length > 0) {
    const matched = PLUGIN_PATH_EXTRACT_RE.exec(input.filePath);
    if (matched !== null && matched[1] !== undefined) {
      pushIfContracted(matched[1]);
    }
  }

  if (result.length === 0 && input.zoneId !== undefined) {
    const fallbackNames = ZONE_DEFAULT_PLUGIN_NAMES[input.zoneId] ?? [];
    for (const name of fallbackNames) {
      pushIfContracted(name);
    }
  }

  return result;
}

/**
 * 渲染插件契约内的单行标签芯片组（空数组时显示柔和占位文本）。
 */
function ContractChipGroup(props: {
  readonly label: string;
  readonly items: readonly string[];
  readonly emptyText?: string;
  readonly accent?: 'default' | 'gate' | 'service' | 'route';
}): react.ReactElement {
  let chipClass = 'jb-causal-contract-chip';
  if (props.accent === 'gate') {
    chipClass = 'jb-causal-contract-chip jb-causal-contract-chip--gate';
  }
  if (props.accent === 'service') {
    chipClass = 'jb-causal-contract-chip jb-causal-contract-chip--service';
  }
  if (props.accent === 'route') {
    chipClass = 'jb-causal-contract-chip jb-causal-contract-chip--route';
  }

  return (
    <div className="jb-causal-contract-row">
      <span className="jb-causal-contract-row__label">{props.label}</span>
      <div className="jb-causal-contract-chips jb-causal-inspector-selectable">
        {props.items.length === 0 && (
          <span className="jb-causal-contract-empty">{props.emptyText ?? '无'}</span>
        )}
        {props.items.map((item) => (
          <span key={item} className={chipClass}>
            {item}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * 架构检查器「插件静态契约（10秒速读）」卡片（直连后端 16/16 PluginContract 实时快照）。
 */
function PluginContractCard(props: {
  readonly pluginNames: readonly string[];
  readonly pluginContracts: Readonly<Record<string, types.PluginContractSnapshot>>;
  readonly plugins: readonly types.ArchPluginSummary[];
}): react.ReactElement | null {
  const [selectedPluginName, setSelectedPluginName] = react.useState<string>('');
  const [showEmptyFields, setShowEmptyFields] = react.useState<boolean>(false);
  const namesKey = props.pluginNames.join(',');

  react.useEffect(() => {
    setSelectedPluginName(props.pluginNames[0] ?? '');
    setShowEmptyFields(false);
  }, [namesKey]);

  if (props.pluginNames.length === 0) return null;

  let activeName = selectedPluginName;
  if (activeName.length === 0 || !props.pluginNames.includes(activeName)) {
    activeName = props.pluginNames[0] ?? '';
  }

  const contract = props.pluginContracts[activeName];
  if (contract === undefined) return null;

  const pluginRuntime = props.plugins.find((item) => item.name === activeName);
  const layerColor = CONTRACT_LAYER_TAG_COLOR[contract.layer] ?? 'default';

  let lifecycleColor = 'warning';
  if (contract.exits.lifecycle === 'hot-reloadable') {
    lifecycleColor = 'success';
  }

  let mountTagText = '';
  let mountTagColor = 'default';
  if (pluginRuntime !== undefined) {
    if (pluginRuntime.state === 'ok') {
      mountTagText = '已挂载';
      mountTagColor = 'green';
    }
    if (pluginRuntime.state === 'failed') {
      mountTagText = '挂载失败';
      mountTagColor = 'error';
    }
    if (pluginRuntime.state === 'unloaded') {
      mountTagText = '未启用';
      mountTagColor = 'default';
    }
  }

  const totalRoutes = contract.exits.routes.length;
  const totalTools = contract.exits.tools.length;
  const totalGates = contract.exits.gates.length;

  interface ContractRowSpec {
    readonly key: string;
    readonly label: string;
    readonly items: readonly string[];
    readonly emptyText: string;
    readonly accent?: 'default' | 'gate' | 'service' | 'route';
    readonly alwaysShow?: boolean;
  }

  const entryRows: readonly ContractRowSpec[] = [
    {
      key: 'entryFunction',
      label: '入口函数',
      items: [`${contract.entryFunction}(ctx, config)`],
      emptyText: '无入口函数',
      accent: 'service',
      alwaysShow: true,
    },
    { key: 'inject', label: '强依赖 inject', items: contract.inject, emptyText: '无前置强依赖' },
    { key: 'optionalInject', label: '可选协同', items: contract.optionalInject, emptyText: '无可选协同' },
    { key: 'coreServices', label: '核心骨架', items: contract.coreServices, emptyText: '不直接触达骨架' },
  ];

  const readRows: readonly ContractRowSpec[] = [
    { key: 'configKeys', label: '配置键', items: contract.reads.configKeys, emptyText: '无配置键读取' },
    { key: 'envVars', label: '环境变量', items: contract.reads.envVars, emptyText: '零环境变量依赖' },
    { key: 'readTables', label: '读数据表', items: contract.reads.tables, emptyText: '无只读表' },
    { key: 'readEvents', label: '监听事件', items: contract.reads.events, emptyText: '无事件监听' },
  ];

  const writeRows: readonly ContractRowSpec[] = [
    { key: 'services', label: '暴露服务', items: contract.writes.services, emptyText: '无对外服务', accent: 'service' },
    { key: 'writeTables', label: '写数据表', items: contract.writes.tables, emptyText: '无写表' },
    { key: 'sessionMetaKeys', label: '会话元键', items: contract.writes.sessionMetaKeys, emptyText: '无会话元键' },
    { key: 'spawnsSessions', label: '派生会话', items: contract.writes.spawnsSessions, emptyText: '无派生会话' },
    { key: 'writeEvents', label: '发射事件', items: contract.writes.events, emptyText: '无主动发事件' },
  ];

  const exitRows: readonly ContractRowSpec[] = [
    { key: 'routes', label: 'HTTP 路由', items: contract.exits.routes, emptyText: '无 HTTP 路由', accent: 'route' },
    { key: 'tools', label: 'AI 工具', items: contract.exits.tools, emptyText: '无 AI 工具' },
    {
      key: 'gates',
      label: '拦截关口',
      items: contract.exits.gates,
      emptyText: '无四关口拦截（拉式/纯服务）',
      accent: 'gate',
    },
  ];

  const allOptionalRows = [...entryRows, ...readRows, ...writeRows, ...exitRows];
  const emptyRowLabels = allOptionalRows
    .filter((row) => row.alwaysShow !== true && row.items.length === 0)
    .map((row) => row.label);

  const filterVisibleRows = (rows: readonly ContractRowSpec[]): readonly ContractRowSpec[] => {
    if (showEmptyFields) return rows;

    return rows.filter((row) => row.alwaysShow === true || row.items.length > 0);
  };

  const visibleEntryRows = filterVisibleRows(entryRows);
  const visibleReadRows = filterVisibleRows(readRows);
  const visibleWriteRows = filterVisibleRows(writeRows);
  const visibleExitRows = filterVisibleRows(exitRows);

  const collapsedSummaryPreview = emptyRowLabels.slice(0, 5).join('、');
  let collapsedSummarySuffix = '';
  if (emptyRowLabels.length > 5) {
    collapsedSummarySuffix = ` 等 ${String(emptyRowLabels.length)} 项`;
  }

  return (
    <div className="jb-causal-inspector-card jb-causal-contract-card" data-contract-plugin={contract.name}>
      <div className="jb-causal-panel-head">
        <span className="jb-causal-panel-head__title">📋 插件静态契约（10秒速读）</span>
        <div className="jb-causal-inspector-badges">
          <antd.Tag color={layerColor} style={{ marginInlineEnd: 0 }}>
            {contract.layer}
          </antd.Tag>
          <antd.Tag color={lifecycleColor} style={{ marginInlineEnd: 0 }}>
            {contract.exits.lifecycle}
          </antd.Tag>
          {mountTagText.length > 0 && (
            <antd.Tag color={mountTagColor} style={{ marginInlineEnd: 0 }}>
              {mountTagText}
            </antd.Tag>
          )}
        </div>
      </div>

      {props.pluginNames.length > 1 && (
        <div className="jb-causal-contract-switcher" role="tablist" aria-label="切换查看插件静态契约">
          {props.pluginNames.map((pName) => {
            const itemContract = props.pluginContracts[pName];
            let pillClass = 'jb-causal-contract-pill';
            if (pName === activeName) {
              pillClass = 'jb-causal-contract-pill jb-causal-contract-pill--active';
            }
            return (
              <button
                key={pName}
                type="button"
                role="tab"
                aria-selected={pName === activeName}
                className={pillClass}
                onClick={() => {
                  setSelectedPluginName(pName);
                  setShowEmptyFields(false);
                }}
              >
                <span className="jb-causal-contract-pill__layer">{itemContract?.layer ?? ''}</span>
                <span>{pName}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="jb-causal-contract-identity jb-causal-inspector-selectable">
        <div className="jb-causal-contract-identity__head">
          <span className="jb-causal-contract-identity__name">{contract.name}</span>
          <span className="jb-causal-contract-identity__ver">v{contract.version}</span>
        </div>
        <div className="jb-causal-contract-identity__summary">{contract.summary}</div>
      </div>

      {visibleEntryRows.length > 0 && (
        <div className="jb-causal-contract-block">
          <span className="jb-causal-inspector-label">① 唯一入口（Entry & DI）</span>
          {visibleEntryRows.map((row) => (
            <ContractChipGroup
              key={row.key}
              label={row.label}
              items={row.items}
              emptyText={row.emptyText}
              accent={row.accent}
            />
          ))}
        </div>
      )}

      {visibleReadRows.length > 0 && (
        <div className="jb-causal-contract-block">
          <span className="jb-causal-inspector-label">② 读入触点（Reads）</span>
          {visibleReadRows.map((row) => (
            <ContractChipGroup
              key={row.key}
              label={row.label}
              items={row.items}
              emptyText={row.emptyText}
              accent={row.accent}
            />
          ))}
        </div>
      )}

      {visibleWriteRows.length > 0 && (
        <div className="jb-causal-contract-block">
          <span className="jb-causal-inspector-label">③ 写入与暴露（Writes）</span>
          {visibleWriteRows.map((row) => (
            <ContractChipGroup
              key={row.key}
              label={row.label}
              items={row.items}
              emptyText={row.emptyText}
              accent={row.accent}
            />
          ))}
        </div>
      )}

      {visibleExitRows.length > 0 && (
        <div className="jb-causal-contract-block">
          <span className="jb-causal-inspector-label">
            ④ 出口清单（Exits · 路由 {String(totalRoutes)} / 工具 {String(totalTools)} / 关口 {String(totalGates)}）
          </span>
          {visibleExitRows.map((row) => (
            <ContractChipGroup
              key={row.key}
              label={row.label}
              items={row.items}
              emptyText={row.emptyText}
              accent={row.accent}
            />
          ))}
        </div>
      )}

      {emptyRowLabels.length > 0 && (
        <div className="jb-causal-contract-empty-summary">
          <span className="jb-causal-contract-empty-summary__text">
            {showEmptyFields && `已展开全部 ${String(emptyRowLabels.length)} 项空声明`}
            {!showEmptyFields && `无声明：${collapsedSummaryPreview}${collapsedSummarySuffix}`}
          </span>
          <button
            type="button"
            className="jb-causal-contract-empty-toggle"
            onClick={() => setShowEmptyFields((prev) => !prev)}
          >
            {showEmptyFields && '折叠空项'}
            {!showEmptyFields && `展开空项 (${String(emptyRowLabels.length)})`}
          </button>
        </div>
      )}

      <div className="jb-causal-contract-block">
        <span className="jb-causal-inspector-label">⑤ 卸载清理说明（Cleanup）</span>
        <div className="jb-causal-contract-cleanup jb-causal-inspector-selectable">{contract.cleanup}</div>
      </div>
    </div>
  );
}

/**
 * 需求备忘录与精准改造指令工作区（嵌于插件详单总览、一级节点检查器与二级函数/表/类型/端口检查器）。
 */
function RequirementWorkspace(props: {
  readonly targetType: 'zone' | 'node';
  readonly targetId: string;
  readonly zoneSpec: causalData.ArchZoneSpec;
  readonly titleOverride?: string;
  readonly nodeSummary?: causalData.CompileArchPromptInput['nodeSummary'];
  readonly allNotes: readonly causalData.ArchRequirementNote[];
  readonly onAddNote: (input: {
    readonly targetType: 'zone' | 'node';
    readonly targetId: string;
    readonly zoneId: causalData.ArchZoneId;
    readonly kind: causalData.ArchRequirementKind;
    readonly content: string;
  }) => void;
  readonly onUpdateNote: (input: {
    readonly id: string;
    readonly content: string;
    readonly kind: causalData.ArchRequirementKind;
  }) => void;
  readonly onToggleDone: (noteId: string) => void;
  readonly onDeleteNote: (noteId: string) => void;
}): react.ReactElement {
  const [draftText, setDraftText] = react.useState<string>('');
  const [draftKind, setDraftKind] = react.useState<causalData.ArchRequirementKind>('new_feature');
  const [editingNoteId, setEditingNoteId] = react.useState<string | undefined>(undefined);
  const [editingText, setEditingText] = react.useState<string>('');
  const [editingKind, setEditingKind] = react.useState<causalData.ArchRequirementKind>('new_feature');
  const [dispatching, setDispatching] = react.useState<boolean>(false);

  const targetNotes = causalData.getArchRequirementsByTarget({
    notes: props.allNotes,
    targetType: props.targetType,
    targetId: props.targetId,
    includeZoneChildren: props.targetType === 'zone',
  });

  let workspaceTitle = props.titleOverride ?? '给本插件提需求 / 迭代备注';
  if (props.titleOverride === undefined && props.targetType === 'node') {
    workspaceTitle = '给本节点提需求 / 迭代备注';
  }

  const compileCurrentPrompt = (): causalData.CompiledArchPrompt => {
    return causalData.compileArchRequirementPrompt({
      targetType: props.targetType,
      zoneId: props.zoneSpec.id,
      zoneTitle: props.zoneSpec.title,
      zoneDirPath: props.zoneSpec.dirPath,
      nodeSummary: props.nodeSummary,
      notes: targetNotes,
      draftText,
      draftKind,
    });
  };

  const handleSaveDraft = (): void => {
    const clean = draftText.trim();
    if (clean.length === 0) {
      void antd.message.warning('请先填写需求描述内容');
      return;
    }
    props.onAddNote({
      targetType: props.targetType,
      targetId: props.targetId,
      zoneId: props.zoneSpec.id,
      kind: draftKind,
      content: clean,
    });
    setDraftText('');
    void antd.message.success('已保存需求到当前浏览器工作区');
  };

  const handleCopyPrompt = async (): Promise<void> => {
    const compiled = compileCurrentPrompt();
    const ok = await copyTextToClipboard(compiled.promptText);
    if (ok) {
      void antd.message.success('已复制精准改造指令（含真实目录、数据表、函数与需求清单）');
      return;
    }
    void antd.message.error('复制失败，请手动选中复制');
  };

  const handleDispatchTask = async (): Promise<void> => {
    const compiled = compileCurrentPrompt();
    const pendingCount = targetNotes.filter((item) => !item.done).length;
    if (draftText.trim().length === 0 && pendingCount === 0) {
      void antd.message.warning('请先填写或保存至少 1 条需求后再派发任务');
      return;
    }

    setDispatching(true);
    try {
      const taskInput = causalData.buildRequirementDispatchTaskInput({
        compiled,
        targetType: props.targetType,
        targetId: props.targetId,
        zoneId: props.zoneSpec.id,
        zoneTitle: props.zoneSpec.title,
      });
      const created = await api.createTask(taskInput);
      void antd.message.success(`已派发到任务清单：${created.title}`);
    } catch {
      const copied = await copyTextToClipboard(compiled.promptText);
      if (copied) {
        void antd.message.warning('任务接口需要管理员登录或离线不可达，已自动复制精准改造指令到剪贴板');
        return;
      }
      void antd.message.error('任务派发失败，请先点击复制改造指令');
    } finally {
      setDispatching(false);
    }
  };

  return (
    <div className="jb-causal-inspector-card jb-causal-req-card">
      <div className="jb-causal-panel-head">
        <span className="jb-causal-panel-head__title">
          <antdIcons.EditOutlined style={{ marginRight: 6, color: 'var(--accent)' }} />
          {workspaceTitle}
        </span>
        <span className="jb-causal-panel-head__count">{String(targetNotes.length)} 条记录</span>
      </div>

      <div className="jb-causal-req-kinds" role="group" aria-label="选择需求类别标签">
        {causalData.ARCH_REQUIREMENT_KINDS.map((kindKey) => {
          const meta = causalData.getArchRequirementKindMeta(kindKey);
          let pillClass = 'jb-causal-req-kind-pill';
          if (draftKind === kindKey) {
            pillClass = 'jb-causal-req-kind-pill jb-causal-req-kind-pill--active';
          }
          return (
            <button
              key={kindKey}
              type="button"
              className={pillClass}
              onClick={() => setDraftKind(kindKey)}
            >
              {meta.label}
            </button>
          );
        })}
      </div>

      <antd.Input.TextArea
        rows={3}
        value={draftText}
        onChange={(ev) => setDraftText(ev.target.value)}
        placeholder={`写下对「${props.nodeSummary?.title ?? props.zoneSpec.title}」的功能扩展、接入口或调整建议…`}
      />

      <div className="jb-causal-req-actions">
        <antd.Button
          type="primary"
          size="small"
          icon={<antdIcons.PlusOutlined />}
          onClick={handleSaveDraft}
        >
          保存需求
        </antd.Button>
        <antd.Button
          size="small"
          icon={<antdIcons.CopyOutlined />}
          onClick={() => void handleCopyPrompt()}
        >
          复制精准改造指令
        </antd.Button>
        <antd.Button
          size="small"
          loading={dispatching}
          icon={<antdIcons.SendOutlined />}
          onClick={() => void handleDispatchTask()}
        >
          一键派发到任务清单
        </antd.Button>
      </div>

      {targetNotes.length > 0 && (
        <div className="jb-causal-req-list">
          {targetNotes.map((note) => {
            const meta = causalData.getArchRequirementKindMeta(note.kind);
            const isEditing = editingNoteId === note.id;
            let rowClass = 'jb-causal-req-item';
            if (note.done) {
              rowClass = 'jb-causal-req-item jb-causal-req-item--done';
            }

            if (isEditing) {
              return (
                <div key={note.id} className={rowClass}>
                  <div className="jb-causal-req-kinds">
                    {causalData.ARCH_REQUIREMENT_KINDS.map((kKey) => {
                      const kMeta = causalData.getArchRequirementKindMeta(kKey);
                      let activeCls = 'jb-causal-req-kind-pill';
                      if (editingKind === kKey) {
                        activeCls = 'jb-causal-req-kind-pill jb-causal-req-kind-pill--active';
                      }
                      return (
                        <button
                          key={kKey}
                          type="button"
                          className={activeCls}
                          onClick={() => setEditingKind(kKey)}
                        >
                          {kMeta.label}
                        </button>
                      );
                    })}
                  </div>
                  <antd.Input.TextArea
                    rows={2}
                    value={editingText}
                    onChange={(ev) => setEditingText(ev.target.value)}
                  />
                  <div className="jb-causal-req-item__btns">
                    <antd.Button
                      size="small"
                      type="primary"
                      onClick={() => {
                        if (editingText.trim().length > 0) {
                          props.onUpdateNote({
                            id: note.id,
                            content: editingText,
                            kind: editingKind,
                          });
                        }
                        setEditingNoteId(undefined);
                      }}
                    >
                      保存修改
                    </antd.Button>
                    <antd.Button size="small" onClick={() => setEditingNoteId(undefined)}>
                      取消
                    </antd.Button>
                  </div>
                </div>
              );
            }

            let toggleDoneTitle = '标为已完成';
            if (note.done) {
              toggleDoneTitle = '重新标为待处理';
            }

            return (
              <div key={note.id} className={rowClass}>
                <div className="jb-causal-req-item__head">
                  <div className="jb-causal-req-item__tags">
                    <antd.Tag color={meta.tagColor} style={{ marginInlineEnd: 0 }}>
                      {meta.label}
                    </antd.Tag>
                    {note.targetType === 'node' && (
                      <span className="jb-causal-req-item__scope">{note.targetId}</span>
                    )}
                    {note.done && (
                      <antd.Tag color="success" style={{ marginInlineEnd: 0 }}>
                        已完成
                      </antd.Tag>
                    )}
                  </div>
                  <div className="jb-causal-req-item__btns">
                    <button
                      type="button"
                      className="jb-causal-icon-action"
                      title={toggleDoneTitle}
                      onClick={() => props.onToggleDone(note.id)}
                    >
                      <antdIcons.CheckCircleOutlined />
                    </button>
                    <button
                      type="button"
                      className="jb-causal-icon-action"
                      title="编辑内容"
                      onClick={() => {
                        setEditingNoteId(note.id);
                        setEditingText(note.content);
                        setEditingKind(note.kind);
                      }}
                    >
                      <antdIcons.EditOutlined />
                    </button>
                    <button
                      type="button"
                      className="jb-causal-icon-action jb-causal-icon-action--danger"
                      title="删除需求"
                      onClick={() => props.onDeleteNote(note.id)}
                    >
                      <antdIcons.DeleteOutlined />
                    </button>
                  </div>
                </div>
                <div className="jb-causal-req-item__text jb-causal-inspector-selectable">{note.content}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 插件分区深度蓝图视图（6 大结构化页签 + 一键钻入二级内部画布）。
 */
function ZoneBlueprintInspector(props: {
  readonly zoneId: causalData.ArchZoneId;
  readonly activeTab: ZoneBlueprintTab;
  readonly activeSnapshot: types.ArchSnapshotRecord | undefined;
  readonly plugins: readonly types.ArchPluginSummary[];
  readonly pluginContracts: Readonly<Record<string, types.PluginContractSnapshot>>;
  readonly allNotes: readonly causalData.ArchRequirementNote[];
  readonly onChangeTab: (tab: ZoneBlueprintTab) => void;
  readonly onJumpToNode: (nodeId: string) => void;
  readonly onJumpToInternalCard: (cardId: string) => void;
  readonly onDrillZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onSelectEdge: (edgeId: string) => void;
  readonly onSelectZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onAddNote: (input: {
    readonly targetType: 'zone' | 'node';
    readonly targetId: string;
    readonly zoneId: causalData.ArchZoneId;
    readonly kind: causalData.ArchRequirementKind;
    readonly content: string;
  }) => void;
  readonly onUpdateNote: (input: {
    readonly id: string;
    readonly content: string;
    readonly kind: causalData.ArchRequirementKind;
  }) => void;
  readonly onToggleDone: (noteId: string) => void;
  readonly onDeleteNote: (noteId: string) => void;
}): react.ReactElement {
  const [fnFilter, setFnFilter] = react.useState<string>('');
  const zoneSpec = causalData.getZoneSpec(props.zoneId);
  const blueprint = causalData.getZoneBlueprint(props.zoneId);
  const zoneNodes = causalData.getNodesByZoneId(props.zoneId);
  const connections = react.useMemo(() => causalData.getZoneConnections(props.zoneId), [props.zoneId]);
  const runtimeSummary = react.useMemo(
    () =>
      causalData.getZoneRuntimeSummary({
        zoneId: props.zoneId,
        activeSnapshot: props.activeSnapshot,
      }),
    [props.zoneId, props.activeSnapshot],
  );

  react.useEffect(() => {
    setFnFilter('');
  }, [props.zoneId]);

  const cleanFnFilter = fnFilter.trim().toLowerCase();
  const filteredFunctions = blueprint.functions.filter((item) => {
    if (cleanFnFilter.length === 0) return true;

    const hay = `${item.name} ${item.filePath} ${item.signature} ${item.purpose}`.toLowerCase();
    return hay.includes(cleanFnFilter);
  });

  const connTotal = connections.incoming.length + connections.outgoing.length + connections.internal.length;

  const tabs: ReadonlyArray<{ readonly key: ZoneBlueprintTab; readonly label: string }> = [
    { key: 'overview', label: '总览与需求' },
    { key: 'functions', label: `全部函数 (${String(blueprint.functions.length)})` },
    { key: 'tables', label: `数据表与存储 (${String(blueprint.tables.length)})` },
    { key: 'types', label: `核心类型 (${String(blueprint.types.length)})` },
    { key: 'connections', label: `跨插件连线 (${String(connTotal)})` },
    { key: 'runtime', label: '当前状态变量' },
  ];

  const handleCopyRuntimeJson = (): void => {
    void copyTextToClipboard(runtimeSummary.jsonPayloadText).then((ok) => {
      if (ok) {
        void antd.message.success('已复制该插件状态变量 JSON 快照');
      }
    });
  };

  return (
    <div className="jb-causal-zone-blueprint">
      <div className="jb-causal-inspector-card">
        <div className="jb-causal-inspector-badges">
          <antd.Tag
            style={{
              marginInlineEnd: 0,
              borderColor: zoneSpec.color,
              color: zoneSpec.color,
              background: zoneSpec.softBg,
            }}
          >
            {zoneSpec.dirPath}
          </antd.Tag>
          <antd.Tag style={{ marginInlineEnd: 0 }}>{String(zoneNodes.length)} 概览节点</antd.Tag>
          <antd.Tag style={{ marginInlineEnd: 0 }}>{String(blueprint.functions.length)} 核验函数</antd.Tag>
          <antd.Tag style={{ marginInlineEnd: 0 }}>{String(blueprint.tables.length)} 表与存储</antd.Tag>
        </div>
        <h3 className="jb-causal-inspector-title jb-causal-inspector-selectable">{zoneSpec.title}</h3>
        <span
          className="jb-causal-inspector-selectable"
          style={{ fontSize: 12.5, lineHeight: 1.55, color: 'var(--text-secondary)' }}
        >
          {blueprint.roleSummary}
        </span>
        <div>
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.ApartmentOutlined />}
            onClick={() => props.onDrillZone(zoneSpec.id)}
          >
            进入内部函数级画布（{String(blueprint.functions.length)} 函数全图）↗
          </antd.Button>
        </div>
      </div>

      <div className="jb-causal-bp-tabs" role="tablist" aria-label="插件详单结构化视图">
        {tabs.map((tab) => {
          let tabClass = 'jb-causal-bp-tab';
          if (props.activeTab === tab.key) {
            tabClass = 'jb-causal-bp-tab jb-causal-bp-tab--active';
          }
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={props.activeTab === tab.key}
              className={tabClass}
              onClick={() => props.onChangeTab(tab.key)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {props.activeTab === 'overview' && (
        <>
          <PluginContractCard
            pluginNames={resolveTargetPluginNames({
              zoneId: props.zoneId,
              pluginContracts: props.pluginContracts,
              plugins: props.plugins,
            })}
            pluginContracts={props.pluginContracts}
            plugins={props.plugins}
          />

          <div className="jb-causal-inspector-card">
            <span className="jb-causal-inspector-label">关联源码模块路径（{String(blueprint.entryFiles.length)}）</span>
            <div className="jb-causal-file-chips jb-causal-inspector-selectable">
              {blueprint.entryFiles.map((file) => (
                <span key={file} className="jb-causal-node-field-chip">
                  {file}
                </span>
              ))}
            </div>
          </div>

          <div className="jb-causal-inspector-card">
            <span className="jb-causal-inspector-label">分区内核心节点直达</span>
            <div className="jb-causal-quick-list">
              {zoneNodes.map((node) => {
                const meta = causalData.getNodeKindMeta(node.kind);
                return (
                  <button
                    key={node.id}
                    type="button"
                    className="jb-causal-rel-pill"
                    onClick={() => props.onJumpToNode(node.id)}
                  >
                    <div className="jb-causal-rel-pill__main">
                      <span className="jb-causal-rel-pill__edge">
                        {meta.shortBadge} · {node.symbolName}
                      </span>
                      <span className="jb-causal-rel-pill__target">{node.title}</span>
                    </div>
                    <antdIcons.AimOutlined />
                  </button>
                );
              })}
            </div>
          </div>

          <RequirementWorkspace
            targetType="zone"
            targetId={zoneSpec.id}
            zoneSpec={zoneSpec}
            allNotes={props.allNotes}
            onAddNote={props.onAddNote}
            onUpdateNote={props.onUpdateNote}
            onToggleDone={props.onToggleDone}
            onDeleteNote={props.onDeleteNote}
          />
        </>
      )}

      {props.activeTab === 'functions' && (
        <div className="jb-causal-inspector-card">
          <antd.Input
            allowClear
            size="small"
            prefix={<antdIcons.SearchOutlined />}
            placeholder="过滤当前插件的函数名、文件或功能…"
            value={fnFilter}
            onChange={(ev) => setFnFilter(ev.target.value)}
          />
          <div className="jb-causal-bp-list">
            {filteredFunctions.map((fnItem) => (
              <div key={`${fnItem.filePath}:${fnItem.name}`} className="jb-causal-bp-card">
                <div className="jb-causal-bp-card__head">
                  <span className="jb-causal-bp-card__name jb-causal-inspector-selectable">{fnItem.name}</span>
                  <span className="jb-causal-bp-card__file jb-causal-inspector-selectable">{fnItem.filePath}</span>
                </div>
                <div className="jb-causal-bp-card__sig jb-causal-inspector-selectable">{fnItem.signature}</div>
                <div className="jb-causal-bp-card__desc jb-causal-inspector-selectable">{fnItem.purpose}</div>
                <button
                  type="button"
                  className="jb-causal-bp-jump"
                  onClick={() => props.onJumpToInternalCard(`${zoneSpec.id}:fn:${fnItem.name}`)}
                >
                  <antdIcons.AimOutlined /> 在内部画布居中看此函数 ↗
                </button>
              </div>
            ))}
            {filteredFunctions.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>没有匹配当前过滤词的函数。</span>
            )}
          </div>
        </div>
      )}

      {props.activeTab === 'tables' && (
        <div className="jb-causal-bp-list">
          {blueprint.tables.map((tbl) => {
            const tblMeta = TABLE_KIND_META[tbl.kind];
            return (
              <div key={tbl.name} className="jb-causal-inspector-card">
                <div className="jb-causal-bp-card__head">
                  <span className="jb-causal-bp-card__name jb-causal-inspector-selectable">{tbl.name}</span>
                  <antd.Tag color={tblMeta.color} style={{ marginInlineEnd: 0 }}>
                    {tblMeta.label}
                  </antd.Tag>
                </div>
                <div className="jb-causal-bp-card__sig jb-causal-inspector-selectable">{tbl.location}</div>
                <span
                  className="jb-causal-inspector-selectable"
                  style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                >
                  {tbl.purpose}
                </span>
                <div className="jb-causal-field-list">
                  {tbl.columns.map((col) => (
                    <div key={col.name} className="jb-causal-field-row jb-causal-inspector-selectable">
                      <div className="jb-causal-field-row__head">
                        <span className="jb-causal-field-row__name">{col.name}</span>
                        <span className="jb-causal-field-row__type">{col.type}</span>
                      </div>
                      <span className="jb-causal-field-row__desc">{col.desc}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {props.activeTab === 'types' && (
        <div className="jb-causal-bp-list">
          {blueprint.types.map((tp) => (
            <div key={`${tp.filePath}:${tp.name}`} className="jb-causal-inspector-card">
              <div className="jb-causal-bp-card__head">
                <span className="jb-causal-bp-card__name jb-causal-inspector-selectable">{tp.name}</span>
                <antd.Tag color={TYPE_KIND_COLOR[tp.kind]} style={{ marginInlineEnd: 0 }}>
                  {tp.kind}
                </antd.Tag>
              </div>
              <div className="jb-causal-bp-card__sig jb-causal-inspector-selectable">{tp.filePath}</div>
              <span className="jb-causal-inspector-selectable" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {tp.purpose}
              </span>
              <div className="jb-causal-file-chips jb-causal-inspector-selectable">
                {tp.keyFields.map((kf) => (
                  <span key={kf} className="jb-causal-node-field-chip">
                    {kf}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {props.activeTab === 'connections' && (
        <div className="jb-causal-bp-list">
          <div className="jb-causal-inspector-card">
            <span className="jb-causal-inspector-label">
              入站触发（其他插件流向本区 · {String(connections.incoming.length)}）
            </span>
            {connections.incoming.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>无跨区入站触发连线。</span>
            )}
            <div className="jb-causal-rel-list">
              {connections.incoming.map((conn) => (
                <div key={conn.edge.id} className="jb-causal-conn-card">
                  <div className="jb-causal-conn-card__top">
                    <antd.Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                      ← 来自 {conn.peerZone?.title ?? conn.sourceNode.zoneId}
                    </antd.Tag>
                    <span className="jb-causal-conn-card__verb">{conn.edge.label}</span>
                  </div>
                  <div className="jb-causal-conn-card__route jb-causal-inspector-selectable">
                    {conn.sourceNode.title} → {conn.targetNode.title}
                  </div>
                  <div className="jb-causal-conn-card__cond jb-causal-inspector-selectable">{conn.edge.condition}</div>
                  <div className="jb-causal-conn-card__btns">
                    <antd.Button size="small" onClick={() => props.onSelectEdge(conn.edge.id)}>
                      查看连线载荷
                    </antd.Button>
                    {conn.peerZone !== undefined && (
                      <antd.Button size="small" type="link" onClick={() => props.onSelectZone(conn.peerZone!.id)}>
                        打开对端插件详单
                      </antd.Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="jb-causal-inspector-card">
            <span className="jb-causal-inspector-label">
              出站流向（本区触发其他插件 · {String(connections.outgoing.length)}）
            </span>
            {connections.outgoing.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>无跨区出站连线。</span>
            )}
            <div className="jb-causal-rel-list">
              {connections.outgoing.map((conn) => (
                <div key={conn.edge.id} className="jb-causal-conn-card">
                  <div className="jb-causal-conn-card__top">
                    <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
                      流向 {conn.peerZone?.title ?? conn.targetNode.zoneId} →
                    </antd.Tag>
                    <span className="jb-causal-conn-card__verb">{conn.edge.label}</span>
                  </div>
                  <div className="jb-causal-conn-card__route jb-causal-inspector-selectable">
                    {conn.sourceNode.title} → {conn.targetNode.title}
                  </div>
                  <div className="jb-causal-conn-card__cond jb-causal-inspector-selectable">{conn.edge.condition}</div>
                  <div className="jb-causal-conn-card__btns">
                    <antd.Button size="small" onClick={() => props.onSelectEdge(conn.edge.id)}>
                      查看连线载荷
                    </antd.Button>
                    {conn.peerZone !== undefined && (
                      <antd.Button size="small" type="link" onClick={() => props.onSelectZone(conn.peerZone!.id)}>
                        打开对端插件详单
                      </antd.Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="jb-causal-inspector-card">
            <span className="jb-causal-inspector-label">
              本区内部流转连线（{String(connections.internal.length)}）
            </span>
            {connections.internal.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>本区为跨区枢纽节点，无内部边。</span>
            )}
            <div className="jb-causal-rel-list">
              {connections.internal.map((conn) => (
                <button
                  key={conn.edge.id}
                  type="button"
                  className="jb-causal-rel-pill"
                  onClick={() => props.onSelectEdge(conn.edge.id)}
                >
                  <div className="jb-causal-rel-pill__main">
                    <span className="jb-causal-rel-pill__edge">{conn.edge.label}</span>
                    <span className="jb-causal-rel-pill__target">
                      {conn.sourceNode.title} → {conn.targetNode.title}
                    </span>
                  </div>
                  <antdIcons.ArrowRightOutlined />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {props.activeTab === 'runtime' && (
        <div className="jb-causal-bp-list">
          <div className="jb-causal-inspector-card">
            <div className="jb-causal-panel-head">
              <span className="jb-causal-panel-head__title">实时与默认状态变量</span>
              <antd.Button
                size="small"
                icon={<antdIcons.CopyOutlined />}
                onClick={handleCopyRuntimeJson}
              >
                复制 JSON 状态
              </antd.Button>
            </div>

            {runtimeSummary.activeSnapshotLabel !== undefined && (
              <antd.Tag color="success" style={{ alignSelf: 'flex-start', marginInlineEnd: 0 }}>
                当前叠加回放：{runtimeSummary.activeSnapshotLabel}
              </antd.Tag>
            )}

            {runtimeSummary.liveNodeEntries.length > 0 && (
              <div className="jb-causal-live-kv-list">
                {runtimeSummary.liveNodeEntries.map((entry) => {
                  let entryTagColor = 'processing';
                  let entryTagText = '运行基线';
                  if (entry.hit) {
                    entryTagColor = 'success';
                    entryTagText = '已命中';
                  }
                  return (
                    <div key={entry.nodeId} className="jb-causal-bp-card">
                      <div className="jb-causal-bp-card__head">
                        <span className="jb-causal-bp-card__name jb-causal-inspector-selectable">
                          {entry.nodeTitle}
                        </span>
                        <antd.Tag color={entryTagColor} style={{ marginInlineEnd: 0 }}>
                          {entryTagText}
                        </antd.Tag>
                      </div>
                      {Object.entries(entry.fields).map(([k, v]) => (
                        <div key={k} className="jb-causal-live-kv-row jb-causal-inspector-selectable">
                          <span className="jb-causal-live-kv-row__key">{k}</span>
                          <span className="jb-causal-live-kv-row__val">{formatFieldValueText(v)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="jb-causal-field-list">
              {runtimeSummary.staticStateKeys.map((st) => (
                <div key={st.key} className="jb-causal-field-row jb-causal-inspector-selectable">
                  <div className="jb-causal-field-row__head">
                    <span className="jb-causal-field-row__name">{st.key}</span>
                    <span className="jb-causal-field-row__type">{st.type}</span>
                  </div>
                  <span className="jb-causal-field-row__desc">
                    默认/来源：{st.defaultValue} — {st.desc}
                  </span>
                </div>
              ))}
            </div>

            <details className="jb-causal-live-raw">
              <summary>展开完整状态变量 JSON 快照</summary>
              <pre className="jb-causal-inspector-selectable">{runtimeSummary.jsonPayloadText}</pre>
            </details>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 二级插件内部画布实体卡片详单视图（展示完整签名、上下游调用链、存储字段、端口跳转及定向提需求）。
 */
function InternalCardInspector(props: {
  readonly card: causalData.InternalGraphNode;
  readonly internalGraph: causalData.PluginInternalGraph;
  readonly zoneSpec: causalData.ArchZoneSpec;
  readonly activeSnapshot: types.ArchSnapshotRecord | undefined;
  readonly plugins: readonly types.ArchPluginSummary[];
  readonly pluginContracts: Readonly<Record<string, types.PluginContractSnapshot>>;
  readonly allNotes: readonly causalData.ArchRequirementNote[];
  readonly onSelectInternalCard: (cardId: string) => void;
  readonly onSelectInternalEdge: (edgeId: string) => void;
  readonly onDrillZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onJumpToOverviewNode: (nodeId: string) => void;
  readonly onAddNote: (input: {
    readonly targetType: 'zone' | 'node';
    readonly targetId: string;
    readonly zoneId: causalData.ArchZoneId;
    readonly kind: causalData.ArchRequirementKind;
    readonly content: string;
  }) => void;
  readonly onUpdateNote: (input: {
    readonly id: string;
    readonly content: string;
    readonly kind: causalData.ArchRequirementKind;
  }) => void;
  readonly onToggleDone: (noteId: string) => void;
  readonly onDeleteNote: (noteId: string) => void;
}): react.ReactElement {
  const { card, internalGraph, zoneSpec } = props;
  const nodeById = new Map(internalGraph.nodes.map((n) => [n.id, n]));
  const upstreamLinks: Array<{
    readonly edge: causalData.InternalGraphEdge;
    readonly peer: causalData.InternalGraphNode;
  }> = [];
  const downstreamLinks: Array<{
    readonly edge: causalData.InternalGraphEdge;
    readonly peer: causalData.InternalGraphNode;
  }> = [];

  for (const e of internalGraph.edges) {
    if (e.target === card.id) {
      const src = nodeById.get(e.source);
      if (src !== undefined) {
        upstreamLinks.push({ edge: e, peer: src });
      }
    }
    if (e.source === card.id) {
      const tgt = nodeById.get(e.target);
      if (tgt !== undefined) {
        downstreamLinks.push({ edge: e, peer: tgt });
      }
    }
  }

  let liveValue: types.ArchNodeLiveValue | undefined;
  if (
    card.linkedOverviewNodeId !== undefined
    && props.activeSnapshot !== undefined
    && typeof props.activeSnapshot.nodeValues === 'object'
    && props.activeSnapshot.nodeValues !== null
  ) {
    liveValue = props.activeSnapshot.nodeValues[card.linkedOverviewNodeId];
  }

  let fieldNames: string[] = [];
  if (card.tableSpec !== undefined) {
    fieldNames = card.tableSpec.columns.map((c) => c.name);
  }
  if (card.typeSpec !== undefined) {
    fieldNames = [...card.typeSpec.keyFields];
  }
  if (card.fnSpec !== undefined) {
    fieldNames = [card.fnSpec.signature];
  }

  const promptNodeSummary: causalData.CompileArchPromptInput['nodeSummary'] = {
    id: card.id,
    title: card.title,
    filePath: card.filePath,
    symbolName: card.symbolName,
    fieldNames,
  };

  let peerZoneSpec: causalData.ArchZoneSpec | undefined;
  if (card.peerZoneId !== undefined) {
    peerZoneSpec = causalData.getZoneSpec(card.peerZoneId);
  }

  return (
    <>
      {props.activeSnapshot !== undefined && card.linkedOverviewNodeId !== undefined && (
        <LiveNodeValuesCard
          nodeId={card.linkedOverviewNodeId}
          activeSnapshot={props.activeSnapshot}
          liveValue={liveValue}
        />
      )}

      <div className="jb-causal-inspector-card">
        <div className="jb-causal-inspector-badges">
          <antd.Tag color={INTERNAL_KIND_TAG_COLOR[card.kind]} style={{ marginInlineEnd: 0 }}>
            {card.badgeLabel} · {causalData.INTERNAL_KIND_META[card.kind].label}
          </antd.Tag>
          <antd.Tag
            style={{
              marginInlineEnd: 0,
              borderColor: zoneSpec.color,
              color: zoneSpec.color,
              background: zoneSpec.softBg,
            }}
          >
            {zoneSpec.dirPath}
          </antd.Tag>
        </div>

        <h3 className="jb-causal-inspector-title jb-causal-inspector-selectable">{card.title}</h3>

        <div className="jb-causal-inspector-sig jb-causal-inspector-selectable">
          <span className="jb-causal-inspector-sig__path">{card.filePath}</span>
          <span>{card.symbolName}</span>
          <span>{card.signatureOrHint}</span>
        </div>

        <div className="jb-causal-inspector-section">
          <span className="jb-causal-inspector-label">具体作用详述</span>
          <span className="jb-causal-inspector-selectable" style={{ fontSize: 12.5, lineHeight: 1.55 }}>
            {card.summary}
          </span>
        </div>

        {card.kind === 'fn' && (
          <div className="jb-causal-inspector-section">
            <span className="jb-causal-inspector-label">输入 → 输出契约</span>
            <div className="jb-causal-io-box jb-causal-inspector-selectable">
              <span>{card.ioHint}</span>
            </div>
          </div>
        )}

        {card.tableSpec !== undefined && (
          <div className="jb-causal-inspector-section">
            <span className="jb-causal-inspector-label">
              数据表 / 缓存结构字段（{String(card.tableSpec.columns.length)}）
            </span>
            <div className="jb-causal-field-list">
              {card.tableSpec.columns.map((col) => (
                <div key={col.name} className="jb-causal-field-row jb-causal-inspector-selectable">
                  <div className="jb-causal-field-row__head">
                    <span className="jb-causal-field-row__name">{col.name}</span>
                    <span className="jb-causal-field-row__type">{col.type}</span>
                  </div>
                  <span className="jb-causal-field-row__desc">{col.desc}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {card.typeSpec !== undefined && (
          <div className="jb-causal-inspector-section">
            <span className="jb-causal-inspector-label">TS 接口关键属性</span>
            <div className="jb-causal-file-chips jb-causal-inspector-selectable">
              {card.typeSpec.keyFields.map((kf) => (
                <span key={kf} className="jb-causal-node-field-chip">
                  {kf}
                </span>
              ))}
            </div>
          </div>
        )}

        {card.kind === 'port' && (
          <div className="jb-causal-inspector-section">
            <span className="jb-causal-inspector-label">跨插件接口条件与传输载荷</span>
            <div className="jb-causal-io-box jb-causal-inspector-selectable">
              <div className="jb-causal-io-box__row">
                <span className="jb-causal-io-box__tag">触发条件</span>
                <span>{card.portCondition ?? card.signatureOrHint}</span>
              </div>
              {card.portPayload !== undefined && (
                <div className="jb-causal-io-box__row">
                  <span className="jb-causal-io-box__tag">传递载荷</span>
                  <span>{card.portPayload}</span>
                </div>
              )}
            </div>
            {peerZoneSpec !== undefined && (
              <div style={{ marginTop: 4 }}>
                <antd.Button
                  type="primary"
                  size="small"
                  icon={<antdIcons.ApartmentOutlined />}
                  onClick={() => props.onDrillZone(peerZoneSpec.id)}
                >
                  钻入对端插件画布：{peerZoneSpec.title} ↗
                </antd.Button>
              </div>
            )}
          </div>
        )}

        {card.linkedOverviewNodeId !== undefined && (
          <div>
            <antd.Button
              size="small"
              icon={<antdIcons.RollbackOutlined />}
              onClick={() => props.onJumpToOverviewNode(card.linkedOverviewNodeId!)}
            >
              在 8 分区总览定位所属主节点
            </antd.Button>
          </div>
        )}
      </div>

      <PluginContractCard
        pluginNames={resolveTargetPluginNames({
          filePath: card.filePath,
          zoneId: zoneSpec.id,
          pluginContracts: props.pluginContracts,
          plugins: props.plugins,
        })}
        pluginContracts={props.pluginContracts}
        plugins={props.plugins}
      />

      <div className="jb-causal-inspector-card">
        <div className="jb-causal-inspector-section">
          <span className="jb-causal-inspector-label">上游调用 / 触发来源（{String(upstreamLinks.length)}）</span>
          {upstreamLinks.length === 0 && (
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
              当前为本子域入口、独立工具路由或被动定义项。
            </span>
          )}
          <div className="jb-causal-rel-list">
            {upstreamLinks.map((item) => (
              <button
                key={item.edge.id}
                type="button"
                className="jb-causal-rel-pill"
                onClick={() => props.onSelectInternalCard(item.peer.id)}
              >
                <div className="jb-causal-rel-pill__main">
                  <span className="jb-causal-rel-pill__edge">
                    ← {item.edge.label} · {item.peer.symbolName}
                  </span>
                  <span className="jb-causal-rel-pill__target">{item.peer.title}</span>
                </div>
                <antdIcons.AimOutlined />
              </button>
            ))}
          </div>
        </div>

        <div className="jb-causal-inspector-section">
          <span className="jb-causal-inspector-label">下游调用 / 读写去向（{String(downstreamLinks.length)}）</span>
          {downstreamLinks.length === 0 && (
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
              当前为终端回传、存储落盘或对外暴露接口。
            </span>
          )}
          <div className="jb-causal-rel-list">
            {downstreamLinks.map((item) => (
              <button
                key={item.edge.id}
                type="button"
                className="jb-causal-rel-pill"
                onClick={() => props.onSelectInternalCard(item.peer.id)}
              >
                <div className="jb-causal-rel-pill__main">
                  <span className="jb-causal-rel-pill__edge">
                    {item.edge.label} → {item.peer.symbolName}
                  </span>
                  <span className="jb-causal-rel-pill__target">{item.peer.title}</span>
                </div>
                <antdIcons.ArrowRightOutlined />
              </button>
            ))}
          </div>
        </div>
      </div>

      <RequirementWorkspace
        targetType="node"
        targetId={card.id}
        zoneSpec={zoneSpec}
        titleOverride={`针对「${card.symbolName}」提需求 / 接线`}
        nodeSummary={promptNodeSummary}
        allNotes={props.allNotes}
        onAddNote={props.onAddNote}
        onUpdateNote={props.onUpdateNote}
        onToggleDone={props.onToggleDone}
        onDeleteNote={props.onDeleteNote}
      />
    </>
  );
}

/**
 * 导览模式右栏顶部面板：突出展示本步关键变量前后变化（Before → After）与全部相关变量清单。
 * @param props 当前步剧本、节点模型、所属分区、实时快照与钻入回调。
 * @returns Before → After 变量对比卡与全量相关变量卡片组合 JSX。
 */
function WalkthroughStepDiffSection(props: {
  readonly step: walkthrough.WalkthroughStepSpec;
  readonly node: causalData.CausalArchNode;
  readonly zoneSpec: causalData.ArchZoneSpec;
  readonly activeSnapshot: types.ArchSnapshotRecord | undefined;
  readonly onDrillZone: (zoneId: causalData.ArchZoneId) => void;
}): react.ReactElement {
  const hydratedChanges = walkthrough.hydrateStepVariableChanges({
    step: props.step,
    activeSnapshot: props.activeSnapshot,
  });
  const allVariables = walkthrough.collectAllRelatedNodeVariables({
    node: props.node,
    activeSnapshot: props.activeSnapshot,
  });

  return (
    <>
      <div className="jb-causal-inspector-card jb-causal-diff-card">
        <div className="jb-causal-panel-head">
          <span className="jb-causal-panel-head__title">⚡ 本步关键变量变化（Before → After）</span>
          <antd.Tag color="processing" style={{ marginInlineEnd: 0 }}>
            第 {String(props.step.stepNumber)} / {String(props.step.totalSteps)} 步
          </antd.Tag>
        </div>

        <span className="jb-causal-inspector-selectable jb-causal-walkthrough-panel-explain">
          {props.step.plainExplain}
        </span>

        <div className="jb-causal-field-list">
          {hydratedChanges.map((item) => {
            let rowClass = 'jb-causal-diff-row jb-causal-inspector-selectable';
            let statusColor = 'default';
            let statusText = '蓝图状态值';
            if (item.isLiveMeasured) {
              rowClass = 'jb-causal-diff-row jb-causal-diff-row--live jb-causal-inspector-selectable';
              statusColor = 'success';
              statusText = '实测值';
            }
            return (
              <div key={item.key} className={rowClass}>
                <div className="jb-causal-diff-row__head">
                  <div>
                    <span className="jb-causal-diff-row__key">{item.key}</span>
                    <span className="jb-causal-diff-row__label"> · {item.label}</span>
                  </div>
                  <antd.Tag color={statusColor} style={{ marginInlineEnd: 0 }}>
                    {statusText}
                  </antd.Tag>
                </div>
                <div className="jb-causal-diff-row__compare">
                  <div className="jb-causal-diff-row__box jb-causal-diff-row__box--before">
                    Before: {item.before}
                  </div>
                  <span className="jb-causal-diff-chip__arrow" aria-hidden="true">
                    →
                  </span>
                  <div className="jb-causal-diff-row__box jb-causal-diff-row__box--after">
                    After: {item.resolvedAfter}
                  </div>
                </div>
                <span className="jb-causal-diff-row__impact">因果影响：{item.impact}</span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="jb-causal-inspector-card">
        <div className="jb-causal-panel-head">
          <span className="jb-causal-panel-head__title">
            全部相关变量（ER 字段 + 真实运行值）
          </span>
          <span className="jb-causal-panel-head__count">共 {String(allVariables.length)} 项</span>
        </div>

        <div className="jb-causal-var-list">
          {allVariables.map((item) => {
            let varRowClass = 'jb-causal-var-row jb-causal-inspector-selectable';
            if (item.fromLiveOnly) {
              varRowClass = 'jb-causal-var-row jb-causal-var-row--extended jb-causal-inspector-selectable';
            }
            return (
              <div key={item.name} className={varRowClass}>
                <div className="jb-causal-field-row__head">
                  <span className="jb-causal-field-row__name">{item.name}</span>
                  <span className="jb-causal-field-row__type">{item.type}</span>
                </div>
                <span className="jb-causal-field-row__desc">{item.desc}</span>
                {item.liveValueText !== undefined && (
                  <div className="jb-causal-field-row__live">实测值：{item.liveValueText}</div>
                )}
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="jb-causal-bp-jump"
          onClick={() => props.onDrillZone(props.zoneSpec.id)}
        >
          <span>钻入所属插件「{props.zoneSpec.title}」全函数图 ↗</span>
        </button>
      </div>
    </>
  );
}

/**
 * 画布底部中央悬浮导览播放器卡片：链路切换、步序点选、大白话说明、关键变量前后对比与自动播放控制。
 * @param props 当前链路、步序索引、自动播放状态、运行快照与导航回调。
 * @returns 悬浮故事与变量变化导览卡片 JSX。
 */
function WalkthroughOverlayCard(props: {
  readonly chainId: causalData.CausalChainId;
  readonly stepIndex: number;
  readonly autoPlay: boolean;
  readonly activeSnapshot: types.ArchSnapshotRecord | undefined;
  readonly onSelectChain: (chainId: causalData.CausalChainId) => void;
  readonly onSelectStep: (stepIndex: number) => void;
  readonly onToggleAutoPlay: () => void;
  readonly onOpenAllVariables: () => void;
  readonly onExit: () => void;
}): react.ReactElement {
  const steps = walkthrough.getWalkthroughSteps(props.chainId);
  const currentStep = walkthrough.getWalkthroughStep({
    chainId: props.chainId,
    stepIndex: props.stepIndex,
  });
  const activeNode = causalData.getNodeById(currentStep.nodeId);
  const zoneSpec = causalData.getZoneSpec(currentStep.zoneId);
  const hydratedChanges = walkthrough.hydrateStepVariableChanges({
    step: currentStep,
    activeSnapshot: props.activeSnapshot,
  });

  let autoLabel = '自动播放';
  let autoBtnType: 'default' | 'primary' = 'default';
  let autoIcon: react.ReactElement = <antdIcons.PlayCircleOutlined />;
  if (props.autoPlay) {
    autoLabel = '暂停';
    autoBtnType = 'primary';
    autoIcon = <antdIcons.PauseCircleOutlined />;
  }

  return (
    <section className="jb-causal-walkthrough-card" aria-label="架构因果路径分步导览">
      <div className="jb-causal-walkthrough-top">
        <div className="jb-causal-walkthrough-chains" role="tablist" aria-label="选择导览主线">
          {causalData.CAUSAL_CHAINS.map((chain) => {
            let pillClass = 'jb-causal-req-kind-pill';
            if (chain.id === props.chainId) {
              pillClass = 'jb-causal-req-kind-pill jb-causal-req-kind-pill--active';
            }
            return (
              <button
                key={chain.id}
                type="button"
                className={pillClass}
                onClick={() => props.onSelectChain(chain.id)}
              >
                {chain.shortTitle}
              </button>
            );
          })}
        </div>

        <div className="jb-causal-walkthrough-meta">
          {props.activeSnapshot !== undefined && (
            <span className="jb-causal-walkthrough-live-badge">
              实测快照：{props.activeSnapshot.label}
            </span>
          )}
          <span className="jb-causal-walkthrough-progress">
            {String(currentStep.stepNumber)} / {String(currentStep.totalSteps)}
          </span>
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.CloseOutlined />}
            onClick={props.onExit}
          >
            退出导览
          </antd.Button>
        </div>
      </div>

      <div className="jb-causal-walkthrough-dots" role="tablist" aria-label="快速跳转步序">
        {steps.map((stepItem, idx) => {
          const stepNode = causalData.getNodeById(stepItem.nodeId);
          let dotClass = 'jb-causal-walkthrough-dot';
          if (idx < currentStep.stepNumber - 1) {
            dotClass = 'jb-causal-walkthrough-dot jb-causal-walkthrough-dot--done';
          }
          if (idx === currentStep.stepNumber - 1) {
            dotClass = 'jb-causal-walkthrough-dot jb-causal-walkthrough-dot--active';
          }
          return (
            <antd.Tooltip
              key={stepItem.nodeId}
              title={`第 ${String(stepItem.stepNumber)} 步：${stepNode?.title ?? stepItem.headline}`}
            >
              <button
                type="button"
                className={dotClass}
                aria-label={`跳到第 ${String(stepItem.stepNumber)} 步`}
                onClick={() => props.onSelectStep(idx)}
              />
            </antd.Tooltip>
          );
        })}
      </div>

      <div className="jb-causal-walkthrough-head">
        <h3 className="jb-causal-walkthrough-head__title">{currentStep.headline}</h3>
        <span className="jb-causal-walkthrough-head__src">
          {zoneSpec.title} · {activeNode?.filePath ?? ''}
        </span>
      </div>

      <p className="jb-causal-walkthrough-explain">{currentStep.plainExplain}</p>

      <div className="jb-causal-walkthrough-diffs">
        <span className="jb-causal-walkthrough-diffs__label">
          ⚡ 本步关键变量变化（Before → After）
        </span>
        <div className="jb-causal-walkthrough-diff-grid">
          {hydratedChanges.map((item) => {
            let chipClass = 'jb-causal-diff-chip';
            let chipTag = '设计值';
            if (item.isLiveMeasured) {
              chipClass = 'jb-causal-diff-chip jb-causal-diff-chip--live';
              chipTag = '实测值';
            }
            return (
              <div key={item.key} className={chipClass}>
                <div className="jb-causal-diff-chip__head">
                  <span className="jb-causal-diff-chip__key" title={item.label}>
                    {item.key} · {item.label}
                  </span>
                  <span className="jb-causal-diff-chip__tag">{chipTag}</span>
                </div>
                <div className="jb-causal-diff-chip__vals">
                  <span className="jb-causal-diff-chip__before">{item.before}</span>
                  <span className="jb-causal-diff-chip__arrow" aria-hidden="true">
                    →
                  </span>
                  <span className="jb-causal-diff-chip__after">{item.resolvedAfter}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="jb-causal-walkthrough-actions">
        <div className="jb-causal-walkthrough-actions__nav">
          <antd.Button
            size="small"
            disabled={currentStep.stepNumber <= 1}
            onClick={() => props.onSelectStep(currentStep.stepNumber - 2)}
          >
            ← 上一步
          </antd.Button>
          <antd.Button
            size="small"
            type={autoBtnType}
            icon={autoIcon}
            onClick={props.onToggleAutoPlay}
          >
            {autoLabel}
          </antd.Button>
          <antd.Button
            size="small"
            type="primary"
            disabled={currentStep.stepNumber >= currentStep.totalSteps}
            onClick={() => props.onSelectStep(currentStep.stepNumber)}
          >
            下一步 →
          </antd.Button>
          <antd.Button size="small" onClick={props.onOpenAllVariables}>
            查看全部变量
          </antd.Button>
        </div>
        <span className="jb-causal-walkthrough-kbd">键盘 ← / → 快速切换步骤</span>
      </div>
    </section>
  );
}

/**
 * 架构画布首次使用 4 步交互式界面引导悬浮卡（不遮挡画布点击，随时可通过「? 界面引导」重看）。
 * @param props 当前引导步序及翻页、跳过与直达启动路径导览回调。
 * @returns 4 步简洁界面引导卡片 JSX。
 */
function OnboardingTourCard(props: {
  readonly stepIndex: number;
  readonly onChangeStep: (nextIndex: number) => void;
  readonly onDismiss: () => void;
  readonly onStartWalkthrough: () => void;
}): react.ReactElement {
  const clamped = Math.max(0, Math.min(props.stepIndex, walkthrough.ARCH_ONBOARDING_STEPS.length - 1));
  const step = walkthrough.ARCH_ONBOARDING_STEPS[clamped]!;
  const isLast = clamped >= walkthrough.ARCH_ONBOARDING_STEPS.length - 1;

  return (
    <section className="jb-causal-onboarding-card" aria-label="架构画布 4 步使用引导">
      <div className="jb-causal-onboarding-top">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <antd.Tag color="processing" style={{ marginInlineEnd: 0 }}>
            {step.badge}
          </antd.Tag>
          <div className="jb-causal-onboarding-dots" aria-hidden="true">
            {walkthrough.ARCH_ONBOARDING_STEPS.map((item) => {
              let dotCls = 'jb-causal-onboarding-dot';
              if (item.index === clamped) {
                dotCls = 'jb-causal-onboarding-dot jb-causal-onboarding-dot--active';
              }
              return <span key={item.index} className={dotCls} />;
            })}
          </div>
        </div>
        <antd.Button size="small" type="text" onClick={props.onDismiss}>
          跳过
        </antd.Button>
      </div>

      <span className="jb-causal-inspector-label">{ONBOARDING_AREA_LABELS[step.highlightArea]}</span>
      <h3 className="jb-causal-onboarding-title">{step.title}</h3>
      <p className="jb-causal-onboarding-desc">{step.description}</p>

      <div className="jb-causal-onboarding-actions">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {clamped > 0 && (
            <antd.Button size="small" onClick={() => props.onChangeStep(clamped - 1)}>
              上一步
            </antd.Button>
          )}
          {!isLast && (
            <antd.Button size="small" type="primary" onClick={() => props.onChangeStep(clamped + 1)}>
              下一步 →
            </antd.Button>
          )}
          {isLast && (
            <antd.Button size="small" onClick={props.onDismiss}>
              完成引导
            </antd.Button>
          )}
        </div>

        {isLast && (
          <antd.Button
            size="small"
            type="primary"
            icon={<antdIcons.PlayCircleOutlined />}
            onClick={props.onStartWalkthrough}
          >
            立即开始「启动路径分步导览」→
          </antd.Button>
        )}
      </div>
    </section>
  );
}

/**
 * 悬浮右侧详情检查器抽屉（默认隐藏；支持 440px ↔ 780px 扩宽、Esc/× 关闭、可自由划选复制源码）。
 */
function FloatingRightInspector(props: {
  readonly open: boolean;
  readonly wide: boolean;
  readonly inspectorFontSize: number;
  readonly onStepFontSize: (delta: number) => void;
  readonly drilledZoneId?: causalData.ArchZoneId;
  readonly internalGraph?: causalData.PluginInternalGraph;
  readonly selectedInternalCard?: causalData.InternalGraphNode;
  readonly selectedInternalEdge?: causalData.InternalGraphEdge;
  readonly focusedZoneId?: causalData.ArchZoneId;
  readonly zoneTab: ZoneBlueprintTab;
  readonly selectedNode: causalData.CausalArchNode | undefined;
  readonly selectedEdge: causalData.CausalArchEdge | undefined;
  readonly activeSnapshot: types.ArchSnapshotRecord | undefined;
  readonly plugins: readonly types.ArchPluginSummary[];
  readonly pluginContracts: Readonly<Record<string, types.PluginContractSnapshot>>;
  readonly isolateNodeLineage: boolean;
  readonly activeWalkthroughStep?: walkthrough.WalkthroughStepSpec;
  readonly allNotes: readonly causalData.ArchRequirementNote[];
  readonly onChangeZoneTab: (tab: ZoneBlueprintTab) => void;
  readonly onToggleWide: () => void;
  readonly onClose: () => void;
  readonly onFocusCurrentOnCanvas: () => void;
  readonly onToggleIsolateLineage: () => void;
  readonly onStartWalkthroughAtNode: (input: {
    readonly chainId: causalData.CausalChainId;
    readonly stepIndex: number;
  }) => void;
  readonly onJumpToNode: (nodeId: string) => void;
  readonly onJumpToInternalCard: (cardId: string) => void;
  readonly onSelectInternalEdge: (edgeId: string) => void;
  readonly onSelectEdge: (edgeId: string) => void;
  readonly onSelectZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onDrillZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onAddNote: (input: {
    readonly targetType: 'zone' | 'node';
    readonly targetId: string;
    readonly zoneId: causalData.ArchZoneId;
    readonly kind: causalData.ArchRequirementKind;
    readonly content: string;
  }) => void;
  readonly onUpdateNote: (input: {
    readonly id: string;
    readonly content: string;
    readonly kind: causalData.ArchRequirementKind;
  }) => void;
  readonly onToggleDone: (noteId: string) => void;
  readonly onDeleteNote: (noteId: string) => void;
}): react.ReactElement | null {
  if (!props.open) return null;

  const {
    selectedNode,
    selectedEdge,
    activeSnapshot,
    focusedZoneId,
    drilledZoneId,
    internalGraph,
    selectedInternalCard,
    selectedInternalEdge,
  } = props;

  let drawerTitle = '详情检查器';
  let drawerBadge = 'Inspector';
  if (selectedInternalCard !== undefined) {
    drawerTitle = '内部函数 / 实体详单';
    drawerBadge = selectedInternalCard.badgeLabel;
  }
  if (selectedInternalCard === undefined && selectedInternalEdge !== undefined) {
    drawerTitle = '内部调用连线详情';
    drawerBadge = selectedInternalEdge.id;
  }
  if (drilledZoneId === undefined && selectedNode !== undefined) {
    drawerTitle = '节点因果检查器';
    drawerBadge = selectedNode.zoneId;
  }
  if (drilledZoneId === undefined && selectedNode === undefined && selectedEdge !== undefined) {
    drawerTitle = '因果连线检查器';
    drawerBadge = selectedEdge.chainId;
  }
  if (
    selectedInternalCard === undefined
    && selectedInternalEdge === undefined
    && selectedNode === undefined
    && selectedEdge === undefined
    && focusedZoneId !== undefined
  ) {
    drawerTitle = '插件分区深层详单';
    drawerBadge = focusedZoneId;
  }

  let drawerClass = 'jb-causal-right-drawer';
  let wideTooltip = '放宽抽屉便于阅读代码与表结构';
  let wideButtonText = '放大';
  let wideIcon: react.ReactElement = <antdIcons.ExpandAltOutlined />;
  if (props.wide) {
    drawerClass = 'jb-causal-right-drawer jb-causal-right-drawer--wide';
    wideTooltip = '还原标准抽屉宽度';
    wideButtonText = '还原';
    wideIcon = <antdIcons.ShrinkOutlined />;
  }

  return (
    <aside className={drawerClass} aria-label={drawerTitle}>
      <div className="jb-causal-drawer-topbar">
        <div className="jb-causal-drawer-topbar__left">
          <span className="jb-causal-drawer-topbar__title">{drawerTitle}</span>
          <span className="jb-causal-drawer-topbar__tag">{drawerBadge}</span>
        </div>
        <div className="jb-causal-drawer-topbar__actions">
          <div className="jb-causal-font-ctrl" title="调节右侧检查器与导览卡片字体大小（12px–18px）">
            <button
              type="button"
              className="jb-causal-font-ctrl__btn"
              disabled={props.inspectorFontSize <= 12}
              onClick={() => props.onStepFontSize(-1)}
              aria-label="减小字号"
            >
              A-
            </button>
            <span className="jb-causal-font-ctrl__val">{String(props.inspectorFontSize)}px</span>
            <button
              type="button"
              className="jb-causal-font-ctrl__btn"
              disabled={props.inspectorFontSize >= 18}
              onClick={() => props.onStepFontSize(1)}
              aria-label="增大字号"
            >
              A+
            </button>
          </div>
          {drilledZoneId === undefined && selectedNode !== undefined && (
            <antd.Tooltip title="打开所属插件分区的全部函数/数据表/类型/需求">
              <antd.Button
                size="small"
                type="text"
                icon={<antdIcons.FolderOpenOutlined />}
                onClick={() => props.onSelectZone(selectedNode.zoneId)}
              >
                所属插件
              </antd.Button>
            </antd.Tooltip>
          )}
          <antd.Tooltip title="在画布中居中框选当前目标">
            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.AimOutlined />}
              onClick={props.onFocusCurrentOnCanvas}
            >
              定位
            </antd.Button>
          </antd.Tooltip>
          <antd.Tooltip title={wideTooltip}>
            <antd.Button
              size="small"
              type="text"
              icon={wideIcon}
              onClick={props.onToggleWide}
            >
              {wideButtonText}
            </antd.Button>
          </antd.Tooltip>
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.CloseOutlined />}
            aria-label="关闭检查器"
            onClick={props.onClose}
          />
        </div>
      </div>

      <div className="jb-causal-drawer-body">
        {selectedInternalCard !== undefined && internalGraph !== undefined && (
          <InternalCardInspector
            card={selectedInternalCard}
            internalGraph={internalGraph}
            zoneSpec={causalData.getZoneSpec(selectedInternalCard.zoneId)}
            activeSnapshot={activeSnapshot}
            plugins={props.plugins}
            pluginContracts={props.pluginContracts}
            allNotes={props.allNotes}
            onSelectInternalCard={props.onJumpToInternalCard}
            onSelectInternalEdge={props.onSelectInternalEdge}
            onDrillZone={props.onDrillZone}
            onJumpToOverviewNode={props.onJumpToNode}
            onAddNote={props.onAddNote}
            onUpdateNote={props.onUpdateNote}
            onToggleDone={props.onToggleDone}
            onDeleteNote={props.onDeleteNote}
          />
        )}

        {selectedInternalCard === undefined
          && selectedInternalEdge !== undefined
          && internalGraph !== undefined
          && (() => {
            const srcCard = internalGraph.nodes.find((n) => n.id === selectedInternalEdge.source);
            const tgtCard = internalGraph.nodes.find((n) => n.id === selectedInternalEdge.target);
            return (
              <div className="jb-causal-inspector-card">
                <div className="jb-causal-inspector-badges">
                  <antd.Tag color="processing" style={{ marginInlineEnd: 0 }}>
                    动作：{selectedInternalEdge.label}
                  </antd.Tag>
                  {selectedInternalEdge.isCrossPort === true && (
                    <antd.Tag color="purple" style={{ marginInlineEnd: 0 }}>
                      跨区端口桥接
                    </antd.Tag>
                  )}
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">调用 / 触发条件</span>
                  <div className="jb-causal-io-box jb-causal-inspector-selectable">
                    <span>{selectedInternalEdge.condition}</span>
                  </div>
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">传递参数与载荷结构</span>
                  <div className="jb-causal-inspector-sig jb-causal-inspector-selectable">
                    <span>{selectedInternalEdge.payloadDesc}</span>
                  </div>
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">点击直接定位两端实体</span>
                  <div className="jb-causal-rel-list">
                    {srcCard !== undefined && (
                      <button
                        type="button"
                        className="jb-causal-rel-pill"
                        onClick={() => props.onJumpToInternalCard(srcCard.id)}
                      >
                        <div className="jb-causal-rel-pill__main">
                          <span className="jb-causal-rel-pill__edge">源头 A · {srcCard.symbolName}</span>
                          <span className="jb-causal-rel-pill__target">{srcCard.title}</span>
                        </div>
                        <antdIcons.AimOutlined />
                      </button>
                    )}
                    {tgtCard !== undefined && (
                      <button
                        type="button"
                        className="jb-causal-rel-pill"
                        onClick={() => props.onJumpToInternalCard(tgtCard.id)}
                      >
                        <div className="jb-causal-rel-pill__main">
                          <span className="jb-causal-rel-pill__edge">目标 B · {tgtCard.symbolName}</span>
                          <span className="jb-causal-rel-pill__target">{tgtCard.title}</span>
                        </div>
                        <antdIcons.ArrowRightOutlined />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}

        {drilledZoneId === undefined && selectedNode !== undefined && (() => {
          const kindMeta = causalData.getNodeKindMeta(selectedNode.kind);
          const chainSpec = causalData.getChainSpec(selectedNode.primaryChainId);
          const zoneSpec = causalData.getZoneSpec(selectedNode.zoneId);
          const relations = causalData.getNodeCausalRelations(selectedNode.id);
          let nodeLiveValue: types.ArchNodeLiveValue | undefined;
          if (
            activeSnapshot !== undefined
            && typeof activeSnapshot.nodeValues === 'object'
            && activeSnapshot.nodeValues !== null
          ) {
            nodeLiveValue = activeSnapshot.nodeValues[selectedNode.id];
          }

          let isolateLabel = '聚焦 A→B 全链路因果';
          let isolateType: 'default' | 'primary' = 'default';
          if (props.isolateNodeLineage) {
            isolateLabel = '退出 A→B 孤立聚焦';
            isolateType = 'primary';
          }

          const promptSummary: causalData.CompileArchPromptInput['nodeSummary'] = {
            id: selectedNode.id,
            title: selectedNode.title,
            filePath: selectedNode.filePath,
            symbolName: selectedNode.symbolName,
            fieldNames: selectedNode.structuredFields.map((f) => f.name),
          };
          let walkthroughStepMatch: walkthrough.WalkthroughStepSpec | undefined;
          if (props.activeWalkthroughStep?.nodeId === selectedNode.id) {
            walkthroughStepMatch = props.activeWalkthroughStep;
          }
          const nodeWalkthroughAnchor = findWalkthroughMatchForNode(selectedNode.id);

          return (
            <>
              {walkthroughStepMatch !== undefined && (
                <WalkthroughStepDiffSection
                  step={walkthroughStepMatch}
                  node={selectedNode}
                  zoneSpec={zoneSpec}
                  activeSnapshot={activeSnapshot}
                  onDrillZone={props.onDrillZone}
                />
              )}

              {activeSnapshot !== undefined && (
                <LiveNodeValuesCard
                  nodeId={selectedNode.id}
                  activeSnapshot={activeSnapshot}
                  liveValue={nodeLiveValue}
                />
              )}

              <PluginContractCard
                pluginNames={resolveTargetPluginNames({
                  nodeId: selectedNode.id,
                  filePath: selectedNode.filePath,
                  zoneId: selectedNode.zoneId,
                  pluginContracts: props.pluginContracts,
                  plugins: props.plugins,
                })}
                pluginContracts={props.pluginContracts}
                plugins={props.plugins}
              />

              <div className="jb-causal-inspector-card">
                <div className="jb-causal-panel-head">
                  <div className="jb-causal-inspector-badges">
                    <antd.Tag color={NODE_KIND_TAG_COLOR[selectedNode.kind]} style={{ marginInlineEnd: 0 }}>
                      {kindMeta.label}
                    </antd.Tag>
                    <antd.Tag
                      style={{
                        marginInlineEnd: 0,
                        borderColor: zoneSpec.color,
                        color: zoneSpec.color,
                        background: zoneSpec.softBg,
                        cursor: 'pointer',
                      }}
                      onClick={() => props.onDrillZone(zoneSpec.id)}
                    >
                      钻入 {zoneSpec.title} ↗
                    </antd.Tag>
                    <antd.Tag
                      style={{
                        marginInlineEnd: 0,
                        borderColor: chainSpec.color,
                        color: chainSpec.color,
                        background: chainSpec.softBg,
                      }}
                    >
                      {chainSpec.shortTitle}
                    </antd.Tag>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {walkthroughStepMatch === undefined && nodeWalkthroughAnchor !== undefined && (
                      <antd.Button
                        size="small"
                        icon={<antdIcons.PlayCircleOutlined />}
                        onClick={() => props.onStartWalkthroughAtNode(nodeWalkthroughAnchor)}
                      >
                        从此步导览
                      </antd.Button>
                    )}
                    <antd.Button size="small" type={isolateType} onClick={props.onToggleIsolateLineage}>
                      {isolateLabel}
                    </antd.Button>
                  </div>
                </div>

                <h3 className="jb-causal-inspector-title jb-causal-inspector-selectable">{selectedNode.title}</h3>

                <div className="jb-causal-inspector-sig jb-causal-inspector-selectable">
                  <span className="jb-causal-inspector-sig__path">{selectedNode.filePath}</span>
                  <span>{selectedNode.symbolName}</span>
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">大白话职责说明</span>
                  <span className="jb-causal-inspector-selectable" style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                    {selectedNode.summary}
                  </span>
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">输入 → 变换后的输出对象结构</span>
                  <div className="jb-causal-io-box jb-causal-inspector-selectable">
                    <div className="jb-causal-io-box__row">
                      <span className="jb-causal-io-box__tag">INPUT · 入口来源</span>
                      <span>{selectedNode.inputSpec}</span>
                    </div>
                    <div className="jb-causal-io-box__row">
                      <span className="jb-causal-io-box__tag">OUTPUT · 变换输出</span>
                      <span>{selectedNode.outputSpec}</span>
                    </div>
                  </div>
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">核心属性与 TS 接口字段表</span>
                  <div className="jb-causal-field-list">
                    {selectedNode.structuredFields.map((fieldItem) => {
                      const liveFieldVal = findMatchingLiveFieldValue(nodeLiveValue, fieldItem.name);
                      return (
                        <div key={fieldItem.name} className="jb-causal-field-row jb-causal-inspector-selectable">
                          <div className="jb-causal-field-row__head">
                            <span className="jb-causal-field-row__name">{fieldItem.name}</span>
                            <span className="jb-causal-field-row__type">{fieldItem.type}</span>
                          </div>
                          <span className="jb-causal-field-row__desc">{fieldItem.desc}</span>
                          {liveFieldVal !== undefined && (
                            <div className="jb-causal-field-row__live">
                              真实值：{formatFieldValueText(liveFieldVal)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="jb-causal-inspector-card">
                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">
                    上游因果（由谁必然触发 · {String(relations.upstream.length)}）
                  </span>
                  {relations.upstream.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      当前节点为本因果链条的起始入口节点。
                    </span>
                  )}
                  <div className="jb-causal-rel-list">
                    {relations.upstream.map((item) => (
                      <button
                        key={item.edge.id}
                        type="button"
                        className="jb-causal-rel-pill"
                        onClick={() => props.onJumpToNode(item.node.id)}
                      >
                        <div className="jb-causal-rel-pill__main">
                          <span className="jb-causal-rel-pill__edge">← {item.edge.label}</span>
                          <span className="jb-causal-rel-pill__target">{item.node.title}</span>
                        </div>
                        <antdIcons.AimOutlined />
                      </button>
                    ))}
                  </div>
                </div>

                <div className="jb-causal-inspector-section">
                  <span className="jb-causal-inspector-label">
                    下游因果（必然触发谁 · {String(relations.downstream.length)}）
                  </span>
                  {relations.downstream.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      当前节点为本链路的终端输出节点。
                    </span>
                  )}
                  <div className="jb-causal-rel-list">
                    {relations.downstream.map((item) => (
                      <button
                        key={item.edge.id}
                        type="button"
                        className="jb-causal-rel-pill"
                        onClick={() => props.onJumpToNode(item.node.id)}
                      >
                        <div className="jb-causal-rel-pill__main">
                          <span className="jb-causal-rel-pill__edge">{item.edge.label} →</span>
                          <span className="jb-causal-rel-pill__target">{item.node.title}</span>
                        </div>
                        <antdIcons.ArrowRightOutlined />
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <RequirementWorkspace
                targetType="node"
                targetId={selectedNode.id}
                zoneSpec={zoneSpec}
                nodeSummary={promptSummary}
                allNotes={props.allNotes}
                onAddNote={props.onAddNote}
                onUpdateNote={props.onUpdateNote}
                onToggleDone={props.onToggleDone}
                onDeleteNote={props.onDeleteNote}
              />
            </>
          );
        })()}

        {drilledZoneId === undefined && selectedNode === undefined && selectedEdge !== undefined && (() => {
          const chainSpec = causalData.getChainSpec(selectedEdge.chainId);
          const sourceNode = causalData.getNodeById(selectedEdge.source);
          const targetNode = causalData.getNodeById(selectedEdge.target);
          return (
            <div className="jb-causal-inspector-card">
              <div className="jb-causal-inspector-badges">
                <antd.Tag color="processing" style={{ marginInlineEnd: 0 }}>
                  动作：{selectedEdge.label}
                </antd.Tag>
                <antd.Tag
                  style={{
                    marginInlineEnd: 0,
                    borderColor: chainSpec.color,
                    color: chainSpec.color,
                    background: chainSpec.softBg,
                  }}
                >
                  {chainSpec.shortTitle}
                </antd.Tag>
                {selectedEdge.isLoopEdge === true && (
                  <antd.Tag color="error" style={{ marginInlineEnd: 0 }}>
                    闭环回写弧线
                  </antd.Tag>
                )}
                {selectedEdge.isCrossChain === true && (
                  <antd.Tag color="purple" style={{ marginInlineEnd: 0 }}>
                    跨区协同桥接
                  </antd.Tag>
                )}
              </div>

              <div className="jb-causal-inspector-section">
                <span className="jb-causal-inspector-label">触发条件（有 A 必然触发 B）</span>
                <div className="jb-causal-io-box jb-causal-inspector-selectable">
                  <span>{selectedEdge.condition}</span>
                </div>
              </div>

              <div className="jb-causal-inspector-section">
                <span className="jb-causal-inspector-label">沿连线传递的数据载荷</span>
                <div className="jb-causal-inspector-sig jb-causal-inspector-selectable">
                  <span>{selectedEdge.payloadDesc}</span>
                </div>
              </div>

              <div className="jb-causal-inspector-section">
                <span className="jb-causal-inspector-label">点击直接聚焦两端节点</span>
                <div className="jb-causal-rel-list">
                  {sourceNode !== undefined && (
                    <button
                      type="button"
                      className="jb-causal-rel-pill"
                      onClick={() => props.onJumpToNode(sourceNode.id)}
                    >
                      <div className="jb-causal-rel-pill__main">
                        <span className="jb-causal-rel-pill__edge">源头 A · {sourceNode.filePath}</span>
                        <span className="jb-causal-rel-pill__target">{sourceNode.title}</span>
                      </div>
                      <antdIcons.AimOutlined />
                    </button>
                  )}
                  {targetNode !== undefined && (
                    <button
                      type="button"
                      className="jb-causal-rel-pill"
                      onClick={() => props.onJumpToNode(targetNode.id)}
                    >
                      <div className="jb-causal-rel-pill__main">
                        <span className="jb-causal-rel-pill__edge">目标 B · {targetNode.filePath}</span>
                        <span className="jb-causal-rel-pill__target">{targetNode.title}</span>
                      </div>
                      <antdIcons.ArrowRightOutlined />
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })()}

        {selectedInternalCard === undefined
          && selectedInternalEdge === undefined
          && selectedNode === undefined
          && selectedEdge === undefined
          && focusedZoneId !== undefined && (
          <ZoneBlueprintInspector
            zoneId={focusedZoneId}
            activeTab={props.zoneTab}
            activeSnapshot={activeSnapshot}
            plugins={props.plugins}
            pluginContracts={props.pluginContracts}
            allNotes={props.allNotes}
            onChangeTab={props.onChangeZoneTab}
            onJumpToNode={props.onJumpToNode}
            onJumpToInternalCard={props.onJumpToInternalCard}
            onDrillZone={props.onDrillZone}
            onSelectEdge={props.onSelectEdge}
            onSelectZone={props.onSelectZone}
            onAddNote={props.onAddNote}
            onUpdateNote={props.onUpdateNote}
            onToggleDone={props.onToggleDone}
            onDeleteNote={props.onDeleteNote}
          />
        )}
      </div>
    </aside>
  );
}

/**
 * 左侧悬浮玻璃抽屉（默认收起，点击极简竖直图标轨的「链路 / 分区 / 图例」弹出浮在画布上方）。
 */
function FloatingLeftDrawer(props: {
  readonly activeTab: LeftRailTab | null;
  readonly activeChainId: causalData.CausalChainFilterId;
  readonly focusedZoneId?: causalData.ArchZoneId;
  readonly drilledZoneId?: causalData.ArchZoneId;
  readonly pendingCounts: ReadonlyMap<causalData.ArchZoneId, number>;
  readonly onSelectChain: (chainId: causalData.CausalChainFilterId) => void;
  readonly onSelectZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onDrillZone: (zoneId: causalData.ArchZoneId) => void;
  readonly onClose: () => void;
}): react.ReactElement | null {
  if (props.activeTab === null) return null;

  let allChainBtnClass = 'jb-causal-chain-btn';
  if (
    props.drilledZoneId === undefined
    && props.activeChainId === causalData.ALL_CHAINS_ID
    && props.focusedZoneId === undefined
  ) {
    allChainBtnClass = 'jb-causal-chain-btn jb-causal-chain-btn--active';
  }

  let drawerTitle = '4 条核心运转链路';
  if (props.activeTab === 'zones') {
    drawerTitle = '8 大插件与公共核心分区';
  }
  if (props.activeTab === 'legend') {
    drawerTitle = '图谱节点与连线图例';
  }

  return (
    <aside className="jb-causal-left-drawer" aria-label={drawerTitle}>
      <div className="jb-causal-drawer-topbar">
        <span className="jb-causal-drawer-topbar__title">{drawerTitle}</span>
        <antd.Button
          size="small"
          type="text"
          icon={<antdIcons.CloseOutlined />}
          aria-label="收起左浮抽屉"
          onClick={props.onClose}
        />
      </div>

      <div className="jb-causal-drawer-body">
        {props.activeTab === 'chains' && (
          <div className="jb-causal-chain-list">
            <button
              type="button"
              className={allChainBtnClass}
              style={{ '--chain-color': '#4c8dff', '--chain-soft': 'rgba(76, 141, 255, 0.14)' } as react.CSSProperties}
              onClick={() => props.onSelectChain(causalData.ALL_CHAINS_ID)}
            >
              <div className="jb-causal-chain-btn__row">
                <span className="jb-causal-chain-btn__name-wrap">
                  <span className="jb-causal-chain-dot" />
                  <span className="jb-causal-chain-btn__name">全部链路与分区总览</span>
                </span>
                <span className="jb-causal-chain-btn__badge">8 区协同</span>
              </div>
              <span className="jb-causal-chain-btn__desc">
                全景查看公共核心与 7 组插件如何通过 4 条主线联动运转。
              </span>
            </button>

            {causalData.CAUSAL_CHAINS.map((chain) => {
              const isSelected = props.drilledZoneId === undefined && props.activeChainId === chain.id;
              let btnClass = 'jb-causal-chain-btn';
              if (isSelected) {
                btnClass = 'jb-causal-chain-btn jb-causal-chain-btn--active';
              }
              return (
                <button
                  key={chain.id}
                  type="button"
                  className={btnClass}
                  style={{ '--chain-color': chain.color, '--chain-soft': chain.softBg } as react.CSSProperties}
                  onClick={() => props.onSelectChain(chain.id)}
                >
                  <div className="jb-causal-chain-btn__row">
                    <span className="jb-causal-chain-btn__name-wrap">
                      <span className="jb-causal-chain-dot" />
                      <span className="jb-causal-chain-btn__name">{chain.name}</span>
                    </span>
                  </div>
                  <span className="jb-causal-chain-btn__sub">{chain.englishTitle}</span>
                  <span className="jb-causal-chain-btn__desc">{chain.summary}</span>
                </button>
              );
            })}
          </div>
        )}

        {props.activeTab === 'zones' && (
          <div className="jb-causal-zone-drawer-list">
            {causalData.ARCH_ZONES.map((zone) => {
              const isZoneActive = props.focusedZoneId === zone.id || props.drilledZoneId === zone.id;
              const bp = causalData.getZoneBlueprint(zone.id);
              const nodeCount = causalData.getNodesByZoneId(zone.id).length;
              const pendingNum = props.pendingCounts.get(zone.id) ?? 0;
              let cardClass = 'jb-causal-zone-drawer-card';
              if (isZoneActive) {
                cardClass = 'jb-causal-zone-drawer-card jb-causal-zone-drawer-card--active';
              }
              return (
                <div
                  key={zone.id}
                  className={cardClass}
                  style={{ '--zone-color': zone.color, '--zone-soft': zone.softBg } as react.CSSProperties}
                >
                  <button
                    type="button"
                    className="jb-causal-zone-drawer-main"
                    onClick={() => props.onSelectZone(zone.id)}
                  >
                    <div className="jb-causal-zone-drawer-card__head">
                      <span className="jb-causal-zone-chip__dot" aria-hidden="true" />
                      <span className="jb-causal-zone-drawer-card__title">{zone.title}</span>
                      {pendingNum > 0 && (
                        <span className="jb-causal-zone__req-badge">{String(pendingNum)} 需求</span>
                      )}
                    </div>
                    <span className="jb-causal-zone-drawer-card__dir">{zone.dirPath}</span>
                    <span className="jb-causal-zone-drawer-card__meta">
                      {String(nodeCount)} 节点 · {String(bp.functions.length)} 函数 · {String(bp.tables.length)} 表
                    </span>
                  </button>
                  <div className="jb-causal-zone-drawer-card__actions">
                    <button
                      type="button"
                      className="jb-causal-zone__drill-btn"
                      onClick={() => props.onDrillZone(zone.id)}
                    >
                      <span>进入内部画布 ↗</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {props.activeTab === 'legend' && (
          <div className="jb-causal-legend-card">
            <div className="jb-causal-panel-head">
              <span className="jb-causal-panel-head__title">两层画布交互与图形语义</span>
              <span className="jb-causal-panel-head__count">点击即透视</span>
            </div>
            <div className="jb-causal-legend-item">
              <div className="jb-causal-legend-glyph">
                <span className="jb-causal-legend-glyph--var" />
              </div>
              <div className="jb-causal-legend-item__text">
                <span className="jb-causal-legend-item__title">ER 数据结构 / TABLE</span>
                <span className="jb-causal-legend-item__sub">双线表卡 · 字段类型、存储路径与实时值</span>
              </div>
            </div>
            <div className="jb-causal-legend-item">
              <div className="jb-causal-legend-glyph">
                <span className="jb-causal-legend-glyph--fn" />
              </div>
              <div className="jb-causal-legend-item__text">
                <span className="jb-causal-legend-item__title">FN 功能 / 处理函数</span>
                <span className="jb-causal-legend-item__sub">左侧色条卡 · 中文作用简述 + 源码函数名</span>
              </div>
            </div>
            <div className="jb-causal-legend-item">
              <div className="jb-causal-legend-glyph">
                <span className="jb-causal-legend-glyph--event" />
              </div>
              <div className="jb-causal-legend-item__text">
                <span className="jb-causal-legend-item__title">EVENT / PORT 端口事件</span>
                <span className="jb-causal-legend-item__sub">总线状态跃迁触发点与跨插件端口跳板</span>
              </div>
            </div>
            <div className="jb-causal-legend-divider" />
            <div className="jb-causal-legend-item__sub">
              提示：点击任意分区的「进入内部画布 ↗」即可在画布上铺开该插件全部函数、表结构、TS 类型与调用关系，再点单个块即可查看具体职责并直接提需求接线。
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * JimuBots 架构画布主组件（即梦级全屏双层无限画布 + 插件函数级内视图 + 8 大插件源码蓝图与需求工作区）。
 * @param props 组件属性契约。
 * @returns 全屏 React Flow 互动架构画布视图。
 */
export function CausalArchView(props: CausalArchViewProps = {}): react.ReactElement {
  const [activeChainId, setActiveChainId] = react.useState<causalData.CausalChainFilterId>(
    props.initialChainId ?? causalData.ALL_CHAINS_ID,
  );
  const [focusedZoneId, setFocusedZoneId] = react.useState<causalData.ArchZoneId | undefined>(undefined);
  const [selectedNodeId, setSelectedNodeId] = react.useState<string | undefined>(undefined);
  const [selectedEdgeId, setSelectedEdgeId] = react.useState<string | undefined>(undefined);
  const [isolateNodeLineage, setIsolateNodeLineage] = react.useState<boolean>(false);

  //M 二级插件内部画布状态：undefined=一级全景画布，ArchZoneId=已钻入对应插件函数级内部画布。
  const [drilledZoneId, setDrilledZoneId] = react.useState<causalData.ArchZoneId | undefined>(undefined);
  const [selectedInternalNodeId, setSelectedInternalNodeId] = react.useState<string | undefined>(undefined);
  const [selectedInternalEdgeId, setSelectedInternalEdgeId] = react.useState<string | undefined>(undefined);
  const [internalCategoryFilter, setInternalCategoryFilter] = react.useState<causalData.InternalNodeKind | 'all'>(
    'all',
  );

  const [searchQuery, setSearchQuery] = react.useState<string>('');
  const [focusNonce, setFocusNonce] = react.useState<number>(0);
  const [explicitFocusIds, setExplicitFocusIds] = react.useState<readonly string[] | undefined>(undefined);

  //M 悬浮控制层状态：左抽屉与右检查器默认均收起，打开即享纯净大视野。
  const [leftRailTab, setLeftRailTab] = react.useState<LeftRailTab | null>(null);
  const [rightDrawerOpen, setRightDrawerOpen] = react.useState<boolean>(false);
  const [rightDrawerWide, setRightDrawerWide] = react.useState<boolean>(false);
  const [zoneBlueprintTab, setZoneBlueprintTab] = react.useState<ZoneBlueprintTab>('overview');
  const [showMiniMap, setShowMiniMap] = react.useState<boolean>(false);
  const [overlaysHidden, setOverlaysHidden] = react.useState<boolean>(false);
  const [inspectorFontSize, setInspectorFontSize] = react.useState<number>(() => {
    try {
      const raw = window.localStorage.getItem('jb_arch_inspector_fs');
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed >= 12 && parsed <= 18) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return 13;
  });

  const handleStepFontSize = react.useCallback((delta: number): void => {
    setInspectorFontSize((prev) => {
      const next = Math.max(12, Math.min(18, prev + delta));
      try {
        window.localStorage.setItem('jb_arch_inspector_fs', String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  //M 需求备注持久化状态（localStorage）。
  const [requirementNotes, setRequirementNotes] = react.useState<readonly causalData.ArchRequirementNote[]>(() =>
    causalData.loadArchRequirements(),
  );

  //M v0.8.045 分步导览与首次 4 步界面引导状态。
  const [walkthroughActive, setWalkthroughActive] = react.useState<boolean>(false);
  const [walkthroughChainId, setWalkthroughChainId] = react.useState<causalData.CausalChainId>('boot');
  const [walkthroughStepIndex, setWalkthroughStepIndex] = react.useState<number>(0);
  const [walkthroughAutoPlay, setWalkthroughAutoPlay] = react.useState<boolean>(false);
  const autoPickedWalkthroughChainRef = react.useRef<causalData.CausalChainId | null>(null);
  const [onboardingOpen, setOnboardingOpen] = react.useState<boolean>(() => !walkthrough.hasSeenArchOnboarding());
  const [onboardingStepIndex, setOnboardingStepIndex] = react.useState<number>(0);

  const [snapshotsData, setSnapshotsData] = react.useState<types.ArchSnapshotsResult | undefined>(undefined);
  const [loadingSnapshots, setLoadingSnapshots] = react.useState<boolean>(false);
  const [selectedSnapshotId, setSelectedSnapshotId] = react.useState<string>(STATIC_BLUEPRINT_ID);
  const refreshAbortRef = react.useRef<AbortController | null>(null);
  const lastSelectedMetaRef = react.useRef<{
    readonly id: string;
    readonly sessionId?: string;
    readonly chainId?: causalData.CausalChainId;
  }>({ id: STATIC_BLUEPRINT_ID });

  const isActive = props.active !== false;
  const isCompact = props.isCompactViewport === true;
  const staticArchHref = getStaticArchHref(props);

  /** 跳转至指定链路与步序的导览节点，同步高亮、打开右栏并可选切入最新实测运行快照。 */
  const applyWalkthroughStep = react.useCallback(
    (input: {
      readonly chainId: causalData.CausalChainId;
      readonly stepIndex: number;
      readonly autoPickSnapshot?: boolean;
    }): void => {
      const step = walkthrough.getWalkthroughStep({
        chainId: input.chainId,
        stepIndex: input.stepIndex,
      });
      setDrilledZoneId(undefined);
      setSelectedInternalNodeId(undefined);
      setSelectedInternalEdgeId(undefined);
      setLeftRailTab(null);
      setOnboardingOpen(false);
      walkthrough.markArchOnboardingSeen({ seen: true });
      setWalkthroughActive(true);
      setWalkthroughChainId(input.chainId);
      setWalkthroughStepIndex(step.stepNumber - 1);
      setActiveChainId(input.chainId);
      setFocusedZoneId(undefined);
      setSelectedNodeId(step.nodeId);
      setSelectedEdgeId(undefined);
      setIsolateNodeLineage(false);
      setRightDrawerOpen(true);
      setExplicitFocusIds([step.nodeId]);
      setFocusNonce((prev) => prev + 1);
      if (input.autoPickSnapshot === true) {
        const matchedSnap = walkthrough.findLatestSnapshotForChain({
          chainId: input.chainId,
          snapshotsData,
        });
        if (matchedSnap !== undefined) {
          setSelectedSnapshotId(matchedSnap.id);
          autoPickedWalkthroughChainRef.current = input.chainId;
        }
      }
    },
    [snapshotsData],
  );

  /** 后端历史快照首次到达时，为已激活导览补充叠加一次对应链路最新实测快照。 */
  react.useEffect(() => {
    if (!walkthroughActive || snapshotsData === undefined) return;
    if (autoPickedWalkthroughChainRef.current === walkthroughChainId) return;

    autoPickedWalkthroughChainRef.current = walkthroughChainId;
    if (selectedSnapshotId !== STATIC_BLUEPRINT_ID) return;

    const matchedSnap = walkthrough.findLatestSnapshotForChain({
      chainId: walkthroughChainId,
      snapshotsData,
    });
    if (matchedSnap !== undefined) {
      setSelectedSnapshotId(matchedSnap.id);
    }
  }, [walkthroughActive, walkthroughChainId, snapshotsData, selectedSnapshotId]);

  /** 按 Escape 键关闭浮窗，或在导览模式下支持 ← / → 方向键切换步序。 */
  react.useEffect(() => {
    if (!isActive || typeof window === 'undefined') return;

    const handleKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        if (onboardingOpen) {
          setOnboardingOpen(false);
          walkthrough.markArchOnboardingSeen({ seen: true });
          return;
        }
        if (rightDrawerOpen) {
          setRightDrawerOpen(false);
          return;
        }
        if (leftRailTab !== null) {
          setLeftRailTab(null);
          return;
        }
        if (walkthroughActive) {
          setWalkthroughActive(false);
          setWalkthroughAutoPlay(false);
        }
        return;
      }

      if (!walkthroughActive || drilledZoneId !== undefined || isEditableKeyboardTarget(ev.target)) {
        return;
      }

      const totalSteps = walkthrough.getWalkthroughSteps(walkthroughChainId).length;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        setWalkthroughAutoPlay(false);
        applyWalkthroughStep({
          chainId: walkthroughChainId,
          stepIndex: Math.max(0, walkthroughStepIndex - 1),
        });
        return;
      }
      if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        setWalkthroughAutoPlay(false);
        applyWalkthroughStep({
          chainId: walkthroughChainId,
          stepIndex: Math.min(totalSteps - 1, walkthroughStepIndex + 1),
        });
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    isActive,
    onboardingOpen,
    rightDrawerOpen,
    leftRailTab,
    walkthroughActive,
    drilledZoneId,
    walkthroughChainId,
    walkthroughStepIndex,
    applyWalkthroughStep,
  ]);

  /** 导览自动播放定时器（每 3.5 秒步进一格，到达末步自动暂停）。 */
  react.useEffect(() => {
    if (!isActive || !walkthroughActive || !walkthroughAutoPlay || drilledZoneId !== undefined) {
      return;
    }

    const totalSteps = walkthrough.getWalkthroughSteps(walkthroughChainId).length;
    if (walkthroughStepIndex >= totalSteps - 1) {
      setWalkthroughAutoPlay(false);
      return;
    }

    const intervalId = window.setInterval(() => {
      const nextIdx = walkthroughStepIndex + 1;
      if (nextIdx >= totalSteps) {
        setWalkthroughAutoPlay(false);
        return;
      }
      applyWalkthroughStep({ chainId: walkthroughChainId, stepIndex: nextIdx });
    }, 3500);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    isActive,
    walkthroughActive,
    walkthroughAutoPlay,
    drilledZoneId,
    walkthroughChainId,
    walkthroughStepIndex,
    applyWalkthroughStep,
  ]);

  /** 持久化需求变更写入 localStorage。 */
  const commitRequirements = react.useCallback((nextNotes: readonly causalData.ArchRequirementNote[]): void => {
    setRequirementNotes(nextNotes);
    causalData.saveArchRequirements({ notes: nextNotes });
  }, []);

  const handleAddRequirement = react.useCallback(
    (input: {
      readonly targetType: 'zone' | 'node';
      readonly targetId: string;
      readonly zoneId: causalData.ArchZoneId;
      readonly kind: causalData.ArchRequirementKind;
      readonly content: string;
    }): void => {
      const nextNotes = causalData.addArchRequirementNote({
        notes: requirementNotes,
        targetType: input.targetType,
        targetId: input.targetId,
        zoneId: input.zoneId,
        kind: input.kind,
        content: input.content,
      });
      commitRequirements(nextNotes);
    },
    [requirementNotes, commitRequirements],
  );

  const handleUpdateRequirement = react.useCallback(
    (input: {
      readonly id: string;
      readonly content: string;
      readonly kind: causalData.ArchRequirementKind;
    }): void => {
      const nextNotes = causalData.updateArchRequirementNote({
        notes: requirementNotes,
        id: input.id,
        content: input.content,
        kind: input.kind,
      });
      commitRequirements(nextNotes);
    },
    [requirementNotes, commitRequirements],
  );

  const handleToggleRequirementDone = react.useCallback(
    (noteId: string): void => {
      const nextNotes = causalData.toggleArchRequirementDone({
        notes: requirementNotes,
        id: noteId,
      });
      commitRequirements(nextNotes);
    },
    [requirementNotes, commitRequirements],
  );

  const handleDeleteRequirement = react.useCallback(
    (noteId: string): void => {
      const nextNotes = causalData.deleteArchRequirementNote({
        notes: requirementNotes,
        id: noteId,
      });
      commitRequirements(nextNotes);
    },
    [requirementNotes, commitRequirements],
  );

  const pendingRequirementCounts = react.useMemo(
    () => causalData.getPendingRequirementCountByZone(requirementNotes),
    [requirementNotes],
  );

  const pendingRequirementByTargetId = react.useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of requirementNotes) {
      if (note.done) {
        continue;
      }
      counts.set(note.targetId, (counts.get(note.targetId) ?? 0) + 1);
    }
    return counts;
  }, [requirementNotes]);

  /** 拉取 4 链路历次运行历史与脱敏变量快照（自动中止上一次未完成请求防竞态乱序）。 */
  const refreshSnapshots = react.useCallback((): void => {
    if (refreshAbortRef.current !== null) {
      refreshAbortRef.current.abort();
    }
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    setLoadingSnapshots(true);
    void api
      .fetchArchSnapshots({ limit: 20, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;

        setSnapshotsData(res);
      })
      .finally(() => {
        if (controller.signal.aborted) return;

        if (refreshAbortRef.current === controller) {
          refreshAbortRef.current = null;
        }
        setLoadingSnapshots(false);
      });
  }, []);

  react.useEffect(() => {
    if (!isActive) return;

    refreshSnapshots();
    return () => {
      if (refreshAbortRef.current !== null) {
        refreshAbortRef.current.abort();
        refreshAbortRef.current = null;
      }
    };
  }, [isActive, refreshSnapshots]);

  const allSnapshotRecords = react.useMemo((): readonly types.ArchSnapshotRecord[] => {
    if (snapshotsData === undefined) return [];

    return [
      ...snapshotsData.boots,
      ...snapshotsData.messages,
      ...snapshotsData.patrols,
      ...snapshotsData.streams,
    ];
  }, [snapshotsData]);

  const activeSnapshot = react.useMemo((): types.ArchSnapshotRecord | undefined => {
    if (selectedSnapshotId === STATIC_BLUEPRINT_ID) return undefined;

    return allSnapshotRecords.find((item) => item.id === selectedSnapshotId);
  }, [allSnapshotRecords, selectedSnapshotId]);

  react.useEffect(() => {
    if (selectedSnapshotId === STATIC_BLUEPRINT_ID) {
      lastSelectedMetaRef.current = { id: STATIC_BLUEPRINT_ID };
      return;
    }
    if (activeSnapshot !== undefined) {
      lastSelectedMetaRef.current = {
        id: activeSnapshot.id,
        sessionId: activeSnapshot.sessionId,
        chainId: activeSnapshot.chainId,
      };
      return;
    }
    if (snapshotsData === undefined) return;

    const prevMeta = lastSelectedMetaRef.current;
    if (prevMeta.sessionId !== undefined && prevMeta.sessionId.length > 0) {
      const sameSessionCandidates = allSnapshotRecords
        .filter((item) => item.sessionId === prevMeta.sessionId)
        .sort((left, right) => right.timestamp - left.timestamp);
      const sameChainMatch = sameSessionCandidates.find((item) => item.chainId === prevMeta.chainId);
      const matched = sameChainMatch ?? sameSessionCandidates[0];
      if (matched !== undefined) {
        setSelectedSnapshotId(matched.id);
        return;
      }
    }
    setSelectedSnapshotId(STATIC_BLUEPRINT_ID);
  }, [activeSnapshot, allSnapshotRecords, selectedSnapshotId, snapshotsData]);

  const replaySelectOptions = react.useMemo(() => {
    const groups: Array<{
      readonly label: string;
      readonly value?: string;
      readonly options?: ReadonlyArray<{
        readonly label: string;
        readonly value: string;
        readonly disabled?: boolean;
      }>;
    }> = [{ label: '静态蓝图模式（全部架构结构）', value: STATIC_BLUEPRINT_ID }];

    if (snapshotsData !== undefined && snapshotsData.boots.length > 0) {
      groups.push({
        label: `1. 启动与装配 · 历次启动 (${String(snapshotsData.boots.length)})`,
        options: snapshotsData.boots.map((rec) => ({ label: rec.label, value: rec.id })),
      });
    }
    if (snapshotsData !== undefined && snapshotsData.messages.length > 0) {
      groups.push({
        label: `2. 消息收发流 · #debug 录制 (${String(snapshotsData.messages.length)})`,
        options: snapshotsData.messages.map((rec) => ({ label: rec.label, value: rec.id })),
      });
    }
    if (snapshotsData !== undefined && snapshotsData.messages.length === 0) {
      groups.push({
        label: '2. 消息收发流 · #debug 录制 (0)',
        options: [
          {
            label: '暂无 #debug 录制（聊天输入 #debug 后刷新即可回放）',
            value: '__empty_debug_hint__',
            disabled: true,
          },
        ],
      });
    }
    if (snapshotsData !== undefined && snapshotsData.patrols.length > 0) {
      groups.push({
        label: `3. 定时巡检与自动派单 (${String(snapshotsData.patrols.length)})`,
        options: snapshotsData.patrols.map((rec) => ({ label: rec.label, value: rec.id })),
      });
    }
    if (snapshotsData !== undefined && snapshotsData.streams.length > 0) {
      groups.push({
        label: `4. 实时日志追踪与推流 (${String(snapshotsData.streams.length)})`,
        options: snapshotsData.streams.map((rec) => ({ label: rec.label, value: rec.id })),
      });
    }
    return groups;
  }, [snapshotsData]);

  const zoneSelectOptions = react.useMemo(
    () =>
      causalData.ARCH_ZONES.map((z) => {
        const bp = causalData.getZoneBlueprint(z.id);
        return {
          value: z.id,
          label: `${z.title} (${String(bp.functions.length)} 函数 · ${String(bp.tables.length)} 表)`,
        };
      }),
    [],
  );

  //M 一级全景元素计算
  const highlight = react.useMemo(
    () =>
      causalData.computeCausalHighlightState({
        activeChainId,
        focusedNodeId: selectedNodeId,
        focusedEdgeId: selectedEdgeId,
        focusedZoneId,
        isolateNodeLineage,
        searchQuery,
        activeSnapshot,
      }),
    [activeChainId, selectedNodeId, selectedEdgeId, focusedZoneId, isolateNodeLineage, searchQuery, activeSnapshot],
  );

  const flowElements = react.useMemo(
    () =>
      causalData.buildReactFlowElements({
        highlight,
        focusedNodeId: selectedNodeId,
        focusedEdgeId: selectedEdgeId,
        focusedZoneId,
        activeSnapshot,
        pendingRequirementCounts,
      }),
    [highlight, selectedNodeId, selectedEdgeId, focusedZoneId, activeSnapshot, pendingRequirementCounts],
  );

  //M 二级插件内部画布元素计算
  const activeInternalGraph = react.useMemo((): causalData.PluginInternalGraph | undefined => {
    if (drilledZoneId === undefined) return undefined;

    return causalData.buildPluginInternalGraph(drilledZoneId);
  }, [drilledZoneId]);

  const internalFlowElements = react.useMemo(() => {
    if (activeInternalGraph === undefined) return undefined;

    return causalData.buildInternalReactFlowElements({
      graph: activeInternalGraph,
      categoryFilter: internalCategoryFilter,
      selectedNodeId: selectedInternalNodeId,
      selectedEdgeId: selectedInternalEdgeId,
      searchQuery,
      activeSnapshot,
      pendingReqCounts: pendingRequirementByTargetId,
    });
  }, [
    activeInternalGraph,
    internalCategoryFilter,
    selectedInternalNodeId,
    selectedInternalEdgeId,
    searchQuery,
    activeSnapshot,
    pendingRequirementByTargetId,
  ]);

  const combinedCanvasNodes = react.useMemo((): xyflow.Node[] => {
    if (internalFlowElements !== undefined) {
      return [...internalFlowElements.subZoneNodes, ...internalFlowElements.cardNodes];
    }
    return [...flowElements.zoneNodes, ...flowElements.nodes];
  }, [internalFlowElements, flowElements]);

  const activeCanvasEdges = react.useMemo((): xyflow.Edge[] => {
    if (internalFlowElements !== undefined) return internalFlowElements.edges;

    return flowElements.edges;
  }, [internalFlowElements, flowElements.edges]);

  const searchHits = react.useMemo(
    () => searchArchAllTargets(searchQuery, activeInternalGraph),
    [searchQuery, activeInternalGraph],
  );

  const selectedNode = react.useMemo(() => {
    if (selectedNodeId === undefined) return undefined;

    return causalData.getNodeById(selectedNodeId);
  }, [selectedNodeId]);

  const selectedEdge = react.useMemo(() => {
    if (selectedEdgeId === undefined) return undefined;

    return causalData.getEdgeById(selectedEdgeId);
  }, [selectedEdgeId]);

  const selectedInternalCard = react.useMemo(() => {
    if (activeInternalGraph === undefined || selectedInternalNodeId === undefined) return undefined;

    return activeInternalGraph.nodes.find((n) => n.id === selectedInternalNodeId);
  }, [activeInternalGraph, selectedInternalNodeId]);

  const selectedInternalEdge = react.useMemo(() => {
    if (activeInternalGraph === undefined || selectedInternalEdgeId === undefined) return undefined;

    return activeInternalGraph.edges.find((e) => e.id === selectedInternalEdgeId);
  }, [activeInternalGraph, selectedInternalEdgeId]);

  let activeViewLabel = '全部总览';
  let activeViewColor = '#4c8dff';
  if (activeSnapshot !== undefined) {
    const snapChain = causalData.getChainSpec(activeSnapshot.chainId);
    activeViewLabel = `回放：${activeSnapshot.label}`;
    activeViewColor = snapChain.color;
  }
  if (activeSnapshot === undefined && focusedZoneId !== undefined) {
    const zSpec = causalData.getZoneSpec(focusedZoneId);
    activeViewLabel = `分区：${zSpec.title}`;
    activeViewColor = zSpec.color;
  }
  if (activeSnapshot === undefined && focusedZoneId === undefined && activeChainId !== causalData.ALL_CHAINS_ID) {
    const activeSpec = causalData.getChainSpec(activeChainId);
    activeViewLabel = activeSpec.name;
    activeViewColor = activeSpec.color;
  }

  /** 进入指定插件的二级内部函数画布。 */
  const handleDrillIntoZone = (zoneId: causalData.ArchZoneId, focusCardId?: string): void => {
    setWalkthroughActive(false);
    setWalkthroughAutoPlay(false);
    setDrilledZoneId(zoneId);
    setInternalCategoryFilter('all');
    setSelectedInternalNodeId(focusCardId);
    setSelectedInternalEdgeId(undefined);
    setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setFocusedZoneId(undefined);
    setLeftRailTab(null);
    if (focusCardId !== undefined) {
      setRightDrawerOpen(true);
      setExplicitFocusIds([focusCardId]);
    }
    if (focusCardId === undefined) {
      setRightDrawerOpen(false);
      setExplicitFocusIds(undefined);
    }
    setFocusNonce((prev) => prev + 1);
  };

  /** 从二级内部画布返回一级 8 分区总览画布。 */
  const handleExitDrillDown = (): void => {
    setDrilledZoneId(undefined);
    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setInternalCategoryFilter('all');
    setRightDrawerOpen(false);
    setExplicitFocusIds(undefined);
    setFocusNonce((prev) => prev + 1);
  };

  /** 切换一级因果运转主线高亮（若当前在二级画布内，自动平滑切回一级主线视角）。 */
  const handleSelectChain = (nextChainId: causalData.CausalChainFilterId): void => {
    setWalkthroughActive(false);
    setWalkthroughAutoPlay(false);
    let resolvedChainId = nextChainId;
    if (
      drilledZoneId === undefined
      && nextChainId !== causalData.ALL_CHAINS_ID
      && nextChainId === activeChainId
    ) {
      resolvedChainId = causalData.ALL_CHAINS_ID;
    }
    setDrilledZoneId(undefined);
    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setActiveChainId(resolvedChainId);
    setFocusedZoneId(undefined);
    setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setIsolateNodeLineage(false);
    setExplicitFocusIds(undefined);
    setFocusNonce((prev) => prev + 1);
  };

  /** 点击插件分区标题或左抽屉分区卡片：高亮整个插件区并打开右侧深层汇总详单抽屉。 */
  const handleSelectZone = (zoneId: causalData.ArchZoneId, preferredTab?: ZoneBlueprintTab): void => {
    setWalkthroughActive(false);
    setWalkthroughAutoPlay(false);
    setDrilledZoneId(undefined);
    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setFocusedZoneId(zoneId);
    setActiveChainId(causalData.ALL_CHAINS_ID);
    setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setIsolateNodeLineage(false);
    setZoneBlueprintTab(preferredTab ?? 'overview');
    setRightDrawerOpen(true);
    setExplicitFocusIds([`zone-${zoneId}`]);
    setFocusNonce((prev) => prev + 1);
  };

  /** 打开当前已钻入插件的右侧汇总 6-Tab 详单抽屉。 */
  const handleOpenDrilledZoneSummary = (): void => {
    if (drilledZoneId === undefined) return;

    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setFocusedZoneId(drilledZoneId);
    setZoneBlueprintTab('overview');
    setRightDrawerOpen(true);
  };

  /** 切换真实运行回放记录。 */
  const handleSelectSnapshot = (nextId: string): void => {
    setSelectedSnapshotId(nextId);
    setFocusedZoneId(undefined);
    setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setIsolateNodeLineage(false);
    setExplicitFocusIds(undefined);
    setActiveChainId(causalData.ALL_CHAINS_ID);
    setFocusNonce((prev) => prev + 1);
  };

  /** 点击画布节点（同时支持一级节点与二级内部卡片）。 */
  const handleSelectNode = (nodeId: string): void => {
    if (drilledZoneId !== undefined) {
      setSelectedInternalNodeId(nodeId);
      setSelectedInternalEdgeId(undefined);
      setFocusedZoneId(undefined);
      setRightDrawerOpen(true);
      setExplicitFocusIds(undefined);
      return;
    }

    const targetNode = causalData.getNodeById(nodeId);
    if (targetNode === undefined) return;

    setSelectedNodeId(nodeId);
    setSelectedEdgeId(undefined);
    setRightDrawerOpen(true);
    if (walkthroughActive) {
      setWalkthroughAutoPlay(false);
      const stepIdx = walkthrough.getWalkthroughSteps(walkthroughChainId).findIndex((s) => s.nodeId === nodeId);
      if (stepIdx >= 0) {
        setWalkthroughStepIndex(stepIdx);
      }
      if (stepIdx < 0) {
        setWalkthroughActive(false);
      }
    }
    if (activeChainId !== causalData.ALL_CHAINS_ID && !targetNode.chainIds.includes(activeChainId)) {
      setActiveChainId(causalData.ALL_CHAINS_ID);
    }
    setExplicitFocusIds(undefined);
  };

  /** 点击连线或连线标签（同时支持一级连线与二级内部连线）。 */
  const handleSelectEdge = (edgeId: string): void => {
    if (drilledZoneId !== undefined) {
      setSelectedInternalEdgeId(edgeId);
      setSelectedInternalNodeId(undefined);
      setFocusedZoneId(undefined);
      setRightDrawerOpen(true);
      return;
    }

    const targetEdge = causalData.getEdgeById(edgeId);
    if (targetEdge === undefined) return;

    setWalkthroughActive(false);
    setWalkthroughAutoPlay(false);
    setSelectedEdgeId(edgeId);
    setSelectedNodeId(undefined);
    setIsolateNodeLineage(false);
    setRightDrawerOpen(true);
    if (activeChainId !== causalData.ALL_CHAINS_ID && targetEdge.chainId !== activeChainId) {
      setActiveChainId(causalData.ALL_CHAINS_ID);
    }
  };

  /** 在一级画布定位节点并打开右侧抽屉。 */
  const handleJumpToNode = (nodeId: string): void => {
    const targetNode = causalData.getNodeById(nodeId);
    if (targetNode === undefined) return;

    setDrilledZoneId(undefined);
    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(undefined);
    setRightDrawerOpen(true);
    if (activeChainId !== causalData.ALL_CHAINS_ID && !targetNode.chainIds.includes(activeChainId)) {
      setActiveChainId(targetNode.primaryChainId);
    }
    setExplicitFocusIds([nodeId]);
    setFocusNonce((prev) => prev + 1);
  };

  /** 在二级内部画布聚焦特定函数/表/类型卡片。 */
  const handleJumpToInternalCard = (cardId: string): void => {
    const colonIdx = cardId.indexOf(':');
    if (colonIdx <= 0) return;

    const zonePrefix = cardId.slice(0, colonIdx) as causalData.ArchZoneId;
    if (drilledZoneId !== zonePrefix) {
      handleDrillIntoZone(zonePrefix, cardId);
      return;
    }
    setSelectedInternalNodeId(cardId);
    setSelectedInternalEdgeId(undefined);
    setFocusedZoneId(undefined);
    setRightDrawerOpen(true);
    setExplicitFocusIds([cardId]);
    setFocusNonce((prev) => prev + 1);
  };

  /** 执行全局搜索命中跳转（函数/表/类型直接钻入插件内部函数画布聚焦该块）。 */
  const handleSelectSearchHit = (hit: ArchSearchHitItem): void => {
    if (hit.internalCardId !== undefined) {
      handleDrillIntoZone(hit.zoneId, hit.internalCardId);
      return;
    }
    if (hit.nodeId !== undefined) {
      handleJumpToNode(hit.nodeId);
      return;
    }
    handleSelectZone(hit.zoneId, hit.preferredTab ?? 'functions');
  };

  /** 点击画布空白处：取消聚焦、关闭导览并收起右侧悬浮抽屉。 */
  const handleClearSelection = (): void => {
    setWalkthroughActive(false);
    setWalkthroughAutoPlay(false);
    setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setSelectedInternalNodeId(undefined);
    setSelectedInternalEdgeId(undefined);
    setFocusedZoneId(undefined);
    setIsolateNodeLineage(false);
    setExplicitFocusIds(undefined);
    setRightDrawerOpen(false);
  };

  /** 复位当前层全图视角与筛选状态。 */
  const handleResetViewport = (): void => {
    setWalkthroughActive(false);
    setWalkthroughAutoPlay(false);
    if (drilledZoneId !== undefined) {
      setSelectedInternalNodeId(undefined);
      setSelectedInternalEdgeId(undefined);
      setInternalCategoryFilter('all');
      setExplicitFocusIds(undefined);
      setRightDrawerOpen(false);
      setFocusNonce((prev) => prev + 1);
      return;
    }
    setActiveChainId(causalData.ALL_CHAINS_ID);
    setFocusedZoneId(undefined);
    setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setIsolateNodeLineage(false);
    setExplicitFocusIds(undefined);
    setRightDrawerOpen(false);
    setFocusNonce((prev) => prev + 1);
  };

  /** 开启或切换一键「启动路径分步导览」。 */
  const handleToggleMainWalkthrough = (): void => {
    if (walkthroughActive && drilledZoneId === undefined) {
      setWalkthroughActive(false);
      setWalkthroughAutoPlay(false);
      setExplicitFocusIds(undefined);
      return;
    }
    let startChain: causalData.CausalChainId = 'boot';
    if (activeChainId !== causalData.ALL_CHAINS_ID) {
      startChain = activeChainId;
    }
    setWalkthroughAutoPlay(false);
    applyWalkthroughStep({
      chainId: startChain,
      stepIndex: 0,
      autoPickSnapshot: true,
    });
  };

  /** 打开或关闭 4 步交互式界面新手引导。 */
  const handleOpenOnboardingTour = (): void => {
    setOnboardingStepIndex(0);
    setOnboardingOpen(true);
    setOverlaysHidden(false);
  };

  /** 跳过或完成 4 步界面引导并写入持久化标记。 */
  const handleDismissOnboarding = (): void => {
    setOnboardingOpen(false);
    walkthrough.markArchOnboardingSeen({ seen: true });
  };

  /** 居中定位当前正在检查的卡片、连线或分区。 */
  const handleFocusCurrentOnCanvas = (): void => {
    if (selectedInternalNodeId !== undefined) {
      setExplicitFocusIds([selectedInternalNodeId]);
      setFocusNonce((prev) => prev + 1);
      return;
    }
    if (selectedInternalEdge !== undefined) {
      setExplicitFocusIds([selectedInternalEdge.source, selectedInternalEdge.target]);
      setFocusNonce((prev) => prev + 1);
      return;
    }
    if (selectedNodeId !== undefined) {
      setExplicitFocusIds([selectedNodeId]);
      setFocusNonce((prev) => prev + 1);
      return;
    }
    if (selectedEdge !== undefined) {
      setExplicitFocusIds([selectedEdge.source, selectedEdge.target]);
      setFocusNonce((prev) => prev + 1);
      return;
    }
    if (focusedZoneId !== undefined && drilledZoneId === undefined) {
      setExplicitFocusIds([`zone-${focusedZoneId}`]);
      setFocusNonce((prev) => prev + 1);
    }
  };

  /** 打开静态全览图谱（/arch）兼容老入口。 */
  const handleOpenStaticArch = (): void => {
    if (props.onOpenStaticArch !== undefined) {
      props.onOpenStaticArch();
      return;
    }
    void nativeLinks.openExternalUrl(staticArchHref, {
      title: 'JimuBots 静态架构全览图谱',
      kindHint: 'same_origin',
    });
  };

  const toggleLeftRailTab = (tab: LeftRailTab): void => {
    if (leftRailTab === tab) {
      setLeftRailTab(null);
      return;
    }
    setLeftRailTab(tab);
  };

  let focusNodeIds: readonly string[] = [];
  if (drilledZoneId === undefined) {
    focusNodeIds = highlight.fitTargetNodeIds;
  }
  if (drilledZoneId !== undefined && activeInternalGraph !== undefined) {
    focusNodeIds = activeInternalGraph.nodes.map((n) => n.id);
  }
  if (explicitFocusIds !== undefined) {
    focusNodeIds = explicitFocusIds;
  }

  let rightDrawerOffsetPx = 0;
  if (!overlaysHidden && rightDrawerOpen && !isCompact) {
    rightDrawerOffsetPx = 454;
    if (rightDrawerWide) {
      rightDrawerOffsetPx = 794;
    }
  }

  let chainsRailBtnClass = 'jb-causal-rail-btn';
  if (leftRailTab === 'chains') {
    chainsRailBtnClass = 'jb-causal-rail-btn jb-causal-rail-btn--active';
  }
  let zonesRailBtnClass = 'jb-causal-rail-btn';
  if (leftRailTab === 'zones') {
    zonesRailBtnClass = 'jb-causal-rail-btn jb-causal-rail-btn--active';
  }
  let legendRailBtnClass = 'jb-causal-rail-btn';
  if (leftRailTab === 'legend') {
    legendRailBtnClass = 'jb-causal-rail-btn jb-causal-rail-btn--active';
  }
  let minimapRailBtnClass = 'jb-causal-rail-btn';
  if (showMiniMap) {
    minimapRailBtnClass = 'jb-causal-rail-btn jb-causal-rail-btn--active';
  }

  let drilledZoneSpec: causalData.ArchZoneSpec | undefined;
  if (drilledZoneId !== undefined) {
    drilledZoneSpec = causalData.getZoneSpec(drilledZoneId);
  }

  let currentWalkthroughStep: walkthrough.WalkthroughStepSpec | undefined;
  let activeWalkthroughTarget: { readonly nodeId: string; readonly stepNumber: number } | undefined;
  if (walkthroughActive && drilledZoneId === undefined) {
    currentWalkthroughStep = walkthrough.getWalkthroughStep({
      chainId: walkthroughChainId,
      stepIndex: walkthroughStepIndex,
    });
    activeWalkthroughTarget = {
      nodeId: currentWalkthroughStep.nodeId,
      stepNumber: currentWalkthroughStep.stepNumber,
    };
  }

  let walkthroughBottomReservePx = 58;
  if (currentWalkthroughStep !== undefined && !overlaysHidden) {
    walkthroughBottomReservePx = 286;
  }

  let walkthroughBtnClass = 'jb-causal-pill-btn jb-causal-pill-btn--walkthrough';
  let walkthroughBtnText = '▶ 启动路径分步导览';
  if (currentWalkthroughStep !== undefined) {
    walkthroughBtnClass =
      'jb-causal-pill-btn jb-causal-pill-btn--walkthrough jb-causal-pill-btn--walkthrough-active';
    walkthroughBtnText = '◼ 退出分步导览';
  }

  return (
    <section
      className="jb-causal-shell"
      data-compact={isCompact}
      data-right-open={rightDrawerOpen}
      data-view-level={drilledZoneId ?? 'overview'}
      aria-label="JimuBots 架构画布"
      style={
        {
          '--drawer-offset': `${String(rightDrawerOffsetPx)}px`,
          '--jb-arch-inspector-fs': `${String(inspectorFontSize)}px`,
          '--jb-arch-story-fs': `${String(inspectorFontSize + 1)}px`,
        } as react.CSSProperties
      }
      onPointerDownCapture={(ev) => clearStrayCanvasSelection(ev.target)}
    >
      <main className="jb-causal-canvas-stage" aria-label="架构互动画布">
        <xyflow.ReactFlowProvider>
          <CausalFlowCanvas
            active={isActive}
            viewKey={drilledZoneId ?? 'overview'}
            nodes={combinedCanvasNodes}
            edges={activeCanvasEdges}
            activeChainId={activeChainId}
            focusNonce={focusNonce}
            focusNodeIds={focusNodeIds}
            showMiniMap={showMiniMap && !overlaysHidden}
            overlaysHidden={overlaysHidden}
            rightDrawerOffsetPx={rightDrawerOffsetPx}
            walkthroughBottomReservePx={walkthroughBottomReservePx}
            activeWalkthroughTarget={activeWalkthroughTarget}
            onToggleMiniMap={() => setShowMiniMap((prev) => !prev)}
            onSelectNode={handleSelectNode}
            onSelectEdge={handleSelectEdge}
            onSelectZone={(zId) => handleSelectZone(zId)}
            onDrillZone={(zId) => handleDrillIntoZone(zId)}
            onClearSelection={handleClearSelection}
            onResetViewport={handleResetViewport}
          />
        </xyflow.ReactFlowProvider>
      </main>

      {overlaysHidden && (
        <div className="jb-causal-float-top">
          <div className="jb-causal-glass-pill">
            <button
              type="button"
              className="jb-causal-pill-btn"
              onClick={() => setOverlaysHidden(false)}
            >
              <antdIcons.EyeOutlined />
              <span>展开浮层</span>
            </button>
          </div>
        </div>
      )}

      {!overlaysHidden && (
        <div className="jb-causal-float-top">
          <div className="jb-causal-float-top__left">
            {drilledZoneId === undefined && (
              <div className="jb-causal-glass-pill jb-causal-glass-pill--brand">
                <antdIcons.ApartmentOutlined style={{ fontSize: 15, color: 'var(--accent)' }} />
                <span className="jb-causal-topbar__title">架构画布</span>
                <span className="jb-causal-topbar__sub">
                  {String(causalData.ARCH_ZONES.length)} 分区 · {String(causalData.CAUSAL_CHAINS.length)} 链路 ·{' '}
                  {String(causalData.CAUSAL_ARCH_NODES.length)} 节点
                </span>
                <span className="jb-causal-pill-divider" aria-hidden="true" />
                <span
                  className="jb-causal-chain-dot"
                  style={{ '--chain-color': activeViewColor } as react.CSSProperties}
                />
                <span className="jb-causal-view-badge">
                  当前视角：<strong>{activeViewLabel}</strong>
                </span>
                <button
                  type="button"
                  className={walkthroughBtnClass}
                  title="手把手分步跟着看每一步关键变量 Before → After 变化（默认叠加最新运行真值）"
                  onClick={handleToggleMainWalkthrough}
                >
                  <span>{walkthroughBtnText}</span>
                </button>
                <button
                  type="button"
                  className="jb-causal-pill-btn jb-causal-pill-btn--accent"
                  title="打开 feishu 飞书通道插件完整 27 函数 + 6 表 + 12 类型内部画布"
                  onClick={() => handleDrillIntoZone('feishu')}
                >
                  <antdIcons.NodeIndexOutlined />
                  <span>钻入飞书插件全函数图</span>
                </button>
                <button
                  type="button"
                  className="jb-causal-pill-btn"
                  title="打开架构画布 4 步界面引导"
                  onClick={handleOpenOnboardingTour}
                >
                  <antdIcons.QuestionCircleOutlined />
                  <span>界面引导</span>
                </button>
                <antd.Button size="small" type="text" onClick={handleResetViewport}>
                  全景复位
                </antd.Button>
                <antd.Tooltip title="收起画布四周浮层获得无遮挡全览视野">
                  <button
                    type="button"
                    className="jb-causal-pill-btn"
                    onClick={() => setOverlaysHidden(true)}
                  >
                    <antdIcons.EyeInvisibleOutlined />
                    <span>收起浮层</span>
                  </button>
                </antd.Tooltip>
              </div>
            )}

            {drilledZoneId !== undefined && drilledZoneSpec !== undefined && activeInternalGraph !== undefined && (
              <>
                <div className="jb-causal-glass-pill jb-causal-glass-pill--brand">
                  <button
                    type="button"
                    className="jb-causal-pill-btn jb-causal-pill-btn--accent"
                    onClick={handleExitDrillDown}
                  >
                    <antdIcons.ArrowLeftOutlined />
                    <span>返回全景总览</span>
                  </button>
                  <span className="jb-causal-pill-divider" aria-hidden="true" />
                  <span
                    className="jb-causal-chain-dot"
                    style={{ '--chain-color': drilledZoneSpec.color } as react.CSSProperties}
                  />
                  <span className="jb-causal-topbar__title">{drilledZoneSpec.title} · 内部函数画布</span>
                  <span className="jb-causal-topbar__sub">
                    {String(activeInternalGraph.stats.functionCount)} 函数 ·{' '}
                    {String(activeInternalGraph.stats.tableCount)} 表 ·{' '}
                    {String(activeInternalGraph.stats.typeCount)} 类型 ·{' '}
                    {String(activeInternalGraph.stats.portCount)} 端口
                  </span>
                  <antd.Select
                    size="small"
                    className="jb-causal-internal-select"
                    value={drilledZoneId}
                    options={zoneSelectOptions}
                    popupMatchSelectWidth={false}
                    onChange={(nextZ) => handleDrillIntoZone(nextZ)}
                    aria-label="切换插件内部画布"
                  />
                  <button
                    type="button"
                    className="jb-causal-pill-btn"
                    onClick={handleOpenDrilledZoneSummary}
                  >
                    <antdIcons.FileTextOutlined />
                    <span>插件汇总详单</span>
                  </button>
                  <antd.Button size="small" type="text" onClick={handleResetViewport}>
                    全景复位
                  </antd.Button>
                  <button
                    type="button"
                    className="jb-causal-pill-btn"
                    onClick={() => setOverlaysHidden(true)}
                  >
                    <antdIcons.EyeInvisibleOutlined />
                    <span>收起浮层</span>
                  </button>
                </div>

                <div className="jb-causal-glass-pill jb-causal-internal-filter-strip">
                  {INTERNAL_FILTER_ITEMS.map((item) => {
                    let pillClass = 'jb-causal-req-kind-pill';
                    if (internalCategoryFilter === item.key) {
                      pillClass = 'jb-causal-req-kind-pill jb-causal-req-kind-pill--active';
                    }
                    return (
                      <button
                        key={item.key}
                        type="button"
                        className={pillClass}
                        onClick={() => setInternalCategoryFilter(item.key)}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          <div className="jb-causal-glass-pill jb-causal-glass-pill--controls">
            <div className="jb-causal-replay-bar">
              <span className="jb-causal-replay-bar__label">
                <antdIcons.HistoryOutlined /> 真实运行回放
              </span>
              <antd.Select
                size="small"
                className="jb-causal-replay-select"
                value={selectedSnapshotId}
                options={replaySelectOptions}
                loading={loadingSnapshots}
                popupMatchSelectWidth={false}
                onChange={(val) => handleSelectSnapshot(String(val))}
                aria-label="选择真实运行历史回放"
              />
              <antd.Tooltip title="刷新后端启动、#debug 消息、巡检与推流历史快照">
                <antd.Button
                  size="small"
                  type="text"
                  icon={<antdIcons.ReloadOutlined spin={loadingSnapshots} />}
                  onClick={() => refreshSnapshots()}
                />
              </antd.Tooltip>
              {activeSnapshot !== undefined && (
                <antd.Button
                  size="small"
                  type="text"
                  onClick={() => handleSelectSnapshot(STATIC_BLUEPRINT_ID)}
                >
                  退出回放
                </antd.Button>
              )}
            </div>

            <div className="jb-causal-search-wrap">
              <antd.Input
                allowClear
                size="small"
                className="jb-causal-search-box"
                prefix={<antdIcons.SearchOutlined />}
                placeholder="搜索节点 / 函数 / 表 / 类型…"
                value={searchQuery}
                onChange={(ev) => setSearchQuery(ev.target.value)}
                onPressEnter={() => {
                  const first = searchHits[0];
                  if (first !== undefined) {
                    handleSelectSearchHit(first);
                  }
                }}
              />
              {searchQuery.trim().length > 0 && (
                <button
                  type="button"
                  className="jb-causal-search-hits"
                  onClick={() => {
                    const first = searchHits[0];
                    if (first !== undefined) {
                      handleSelectSearchHit(first);
                    }
                  }}
                >
                  命中 {String(searchHits.length)} 处
                </button>
              )}
              {searchQuery.trim().length > 0 && searchHits.length > 0 && (
                <div className="jb-causal-search-dropdown" role="listbox" aria-label="架构搜索命中清单">
                  {searchHits.slice(0, 8).map((hit) => (
                    <button
                      key={hit.key}
                      type="button"
                      className="jb-causal-search-hit-item"
                      onClick={() => handleSelectSearchHit(hit)}
                    >
                      <span className="jb-causal-search-hit-item__kind">{hit.kindLabel}</span>
                      <div className="jb-causal-search-hit-item__text">
                        <strong>{hit.title}</strong>
                        <span>{hit.subtitle}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.CompassOutlined />}
              onClick={handleOpenStaticArch}
            >
              静态全览（/arch）
            </antd.Button>
          </div>
        </div>
      )}

      {!overlaysHidden && (
        <nav className="jb-causal-float-rail" aria-label="画布快速控制轨">
          <antd.Tooltip title="4 条核心运转链路" placement="right">
            <button
              type="button"
              className={chainsRailBtnClass}
              aria-label="链路"
              onClick={() => toggleLeftRailTab('chains')}
            >
              <antdIcons.NodeIndexOutlined />
              <span>链路</span>
            </button>
          </antd.Tooltip>

          <antd.Tooltip title="8 大插件与公共核心分区（可钻入内部画布）" placement="right">
            <button
              type="button"
              className={zonesRailBtnClass}
              aria-label="分区"
              onClick={() => toggleLeftRailTab('zones')}
            >
              <antdIcons.AppstoreOutlined />
              <span>分区</span>
            </button>
          </antd.Tooltip>

          <antd.Tooltip title="节点图形图例" placement="right">
            <button
              type="button"
              className={legendRailBtnClass}
              aria-label="图例"
              onClick={() => toggleLeftRailTab('legend')}
            >
              <antdIcons.InfoCircleOutlined />
              <span>图例</span>
            </button>
          </antd.Tooltip>

          <span className="jb-causal-rail-divider" aria-hidden="true" />

          <antd.Tooltip title="全景复位画布" placement="right">
            <button
              type="button"
              className="jb-causal-rail-btn"
              aria-label="复位"
              onClick={handleResetViewport}
            >
              <antdIcons.CompressOutlined />
              <span>复位</span>
            </button>
          </antd.Tooltip>

          <antd.Tooltip title="开关右下角缩略小地图" placement="right">
            <button
              type="button"
              className={minimapRailBtnClass}
              aria-label="小地图"
              onClick={() => setShowMiniMap((prev) => !prev)}
            >
              <antdIcons.BorderOuterOutlined />
              <span>地图</span>
            </button>
          </antd.Tooltip>

          <antd.Tooltip title="收起全部浮层" placement="right">
            <button
              type="button"
              className="jb-causal-rail-btn"
              aria-label="隐藏浮层"
              onClick={() => setOverlaysHidden(true)}
            >
              <antdIcons.EyeInvisibleOutlined />
              <span>隐藏</span>
            </button>
          </antd.Tooltip>
        </nav>
      )}

      {!overlaysHidden && (
        <FloatingLeftDrawer
          activeTab={leftRailTab}
          activeChainId={activeChainId}
          focusedZoneId={focusedZoneId}
          drilledZoneId={drilledZoneId}
          pendingCounts={pendingRequirementCounts}
          onSelectChain={handleSelectChain}
          onSelectZone={(zId) => handleSelectZone(zId)}
          onDrillZone={(zId) => handleDrillIntoZone(zId)}
          onClose={() => setLeftRailTab(null)}
        />
      )}

      {!overlaysHidden && (
        <FloatingRightInspector
          open={rightDrawerOpen}
          wide={rightDrawerWide}
          drilledZoneId={drilledZoneId}
          internalGraph={activeInternalGraph}
          selectedInternalCard={selectedInternalCard}
          selectedInternalEdge={selectedInternalEdge}
          focusedZoneId={focusedZoneId}
          zoneTab={zoneBlueprintTab}
          selectedNode={selectedNode}
          selectedEdge={selectedEdge}
          activeSnapshot={activeSnapshot}
          plugins={snapshotsData?.plugins ?? []}
          pluginContracts={snapshotsData?.pluginContracts ?? {}}
          isolateNodeLineage={isolateNodeLineage}
          activeWalkthroughStep={currentWalkthroughStep}
          allNotes={requirementNotes}
          onChangeZoneTab={setZoneBlueprintTab}
          onToggleWide={() => setRightDrawerWide((prev) => !prev)}
          inspectorFontSize={inspectorFontSize}
          onStepFontSize={handleStepFontSize}
          onClose={() => setRightDrawerOpen(false)}
          onFocusCurrentOnCanvas={handleFocusCurrentOnCanvas}
          onToggleIsolateLineage={() => {
            setIsolateNodeLineage((prev) => !prev);
            setFocusNonce((prev) => prev + 1);
          }}
          onStartWalkthroughAtNode={(match) => {
            setWalkthroughAutoPlay(false);
            applyWalkthroughStep({
              chainId: match.chainId,
              stepIndex: match.stepIndex,
              autoPickSnapshot: true,
            });
          }}
          onJumpToNode={handleJumpToNode}
          onJumpToInternalCard={handleJumpToInternalCard}
          onSelectInternalEdge={handleSelectEdge}
          onSelectEdge={handleSelectEdge}
          onSelectZone={(zId) => handleSelectZone(zId)}
          onDrillZone={(zId) => handleDrillIntoZone(zId)}
          onAddNote={handleAddRequirement}
          onUpdateNote={handleUpdateRequirement}
          onToggleDone={handleToggleRequirementDone}
          onDeleteNote={handleDeleteRequirement}
        />
      )}

      {!overlaysHidden && currentWalkthroughStep !== undefined && (
        <WalkthroughOverlayCard
          chainId={walkthroughChainId}
          stepIndex={walkthroughStepIndex}
          autoPlay={walkthroughAutoPlay}
          activeSnapshot={activeSnapshot}
          onSelectChain={(nextChainId) => {
            setWalkthroughAutoPlay(false);
            applyWalkthroughStep({
              chainId: nextChainId,
              stepIndex: 0,
              autoPickSnapshot: true,
            });
          }}
          onSelectStep={(nextStepIndex) => {
            setWalkthroughAutoPlay(false);
            applyWalkthroughStep({
              chainId: walkthroughChainId,
              stepIndex: nextStepIndex,
            });
          }}
          onToggleAutoPlay={() => setWalkthroughAutoPlay((prev) => !prev)}
          onOpenAllVariables={() => setRightDrawerOpen(true)}
          onExit={() => {
            setWalkthroughActive(false);
            setWalkthroughAutoPlay(false);
            setExplicitFocusIds(undefined);
          }}
        />
      )}

      {!overlaysHidden && onboardingOpen && (
        <OnboardingTourCard
          stepIndex={onboardingStepIndex}
          onChangeStep={setOnboardingStepIndex}
          onDismiss={handleDismissOnboarding}
          onStartWalkthrough={() => {
            setWalkthroughAutoPlay(false);
            applyWalkthroughStep({
              chainId: 'boot',
              stepIndex: 0,
              autoPickSnapshot: true,
            });
          }}
        />
      )}
    </section>
  );
}
