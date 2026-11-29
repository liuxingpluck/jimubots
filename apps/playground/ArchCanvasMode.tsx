/**
 * JimuBots 双形态学习系统：形态 A —— 互动架构点亮画布（ArchCanvasMode.tsx）。
 * - 纯 React + 响应式 SVG 多形状交互画布（方块=插件/服务、菱形=事件/四关口、三角形=判断/安全闸门）；
 * - 激活节点呼吸光晕、已走过节点柔和常亮、未走过节点低调暗化、激活连线流动虚线动画；
 * - 支持点击任意节点直跳对应步骤、场景与多分支实时切换、自动播放播控条与右侧变量 Diff 透视面板。
 */
import * as React from 'react';
import type {
  ArchCanvasEdge,
  ArchCanvasNode,
  ArchScenario,
  ArchScenarioBranch,
  ArchScenarioStep,
} from './PlaygroundData.ts';
import * as dataMod from './PlaygroundData.ts';

/** 画布视口尺寸常量。 */
const SVG_VIEWBOX_WIDTH = 980;
const SVG_VIEWBOX_HEIGHT = 584;

/** 节点半宽与半高常量，用于精确计算连线端点与图元渲染。 */
const SERVICE_HALF_W = 86;
const SERVICE_HALF_H = 29;
const DIAMOND_HALF_W = 88;
const DIAMOND_HALF_H = 34;
const TRIANGLE_HALF_W = 82;
const TRIANGLE_HALF_H = 34;

/** 节点在当前步骤中的可视化状态枚举。 */
type NodeVisualState = 'active' | 'visited' | 'unvisited';

/** 单条运行时变量 Diff 渲染结构。 */
interface VariableDiffRow {
  readonly key: string;              /** 变量名 */
  readonly currentValue: string;     /** 当前步骤值 */
  readonly previousValue: string | null; /** 上一步的值（若首步则为 null） */
  readonly diffKind: 'unchanged' | 'new' | 'changed'; /** 变化类型 */
}

/** 形态 A 组件入参（预留扩展）。 */
export interface ArchCanvasModeProps {
  readonly activeTheme: 'dark' | 'light'; /** 当前页面主题模式 */
}

/**
 * 按 ID 查找架构场景，找不到时回退首个场景。
 * @param scenarioId 目标场景 ID。
 * @returns 匹配的场景定义。
 */
function getScenarioById(scenarioId: string): ArchScenario {
  for (const scenario of dataMod.ARCH_SCENARIOS) {
    if (scenario.id === scenarioId) return scenario;
  }
  return dataMod.ARCH_SCENARIOS[0] as ArchScenario;
}

/**
 * 按 ID 查找当前场景下的分支，找不到时回退首个分支。
 * @param scenario 当前场景定义。
 * @param branchId 目标分支 ID。
 * @returns 匹配的分支定义。
 */
function getBranchById(scenario: ArchScenario, branchId: string): ArchScenarioBranch {
  for (const branch of scenario.branches) {
    if (branch.id === branchId) return branch;
  }
  return scenario.branches[0] as ArchScenarioBranch;
}

/**
 * 汇总到指定步数为止已走过的全部节点与连线集合。
 * @param steps 当前分支全部步骤。
 * @param currentIndex 当前步骤下标（0-based）。
 * @returns 已访问节点与已访问连线的集合对象。
 */
function getVisitedSets(
  steps: readonly ArchScenarioStep[],
  currentIndex: number,
): { readonly nodes: Set<string>; readonly edges: Set<string> } {
  const visitedNodes = new Set<string>();
  const visitedEdges = new Set<string>();

  for (let idx = 0; idx < currentIndex; idx += 1) {
    const step = steps[idx];
    if (step === undefined) continue;
    for (const nodeId of step.activeNodeIds) {
      visitedNodes.add(nodeId);
    }
    for (const edgeId of step.activeEdgeIds) {
      visitedEdges.add(edgeId);
    }
  }

  return { nodes: visitedNodes, edges: visitedEdges };
}

/**
 * 计算某个节点在当前步骤中的点亮状态。
 * @param nodeId 节点 ID。
 * @param activeNodeSet 本步激活节点集。
 * @param visitedNodeSet 之前已走过节点集。
 * @returns 节点视觉状态。
 */
function getNodeVisualState(
  nodeId: string,
  activeNodeSet: ReadonlySet<string>,
  visitedNodeSet: ReadonlySet<string>,
): NodeVisualState {
  if (activeNodeSet.has(nodeId)) return 'active';
  if (visitedNodeSet.has(nodeId)) return 'visited';

  return 'unvisited';
}

/**
 * 依据两节点坐标构造平滑贝塞尔 SVG 连线路径与中点标签坐标。
 * @param fromNode 起点节点。
 * @param toNode 终点节点。
 * @returns SVG path 字符串与标签中心坐标。
 */
function buildEdgeGeometry(
  fromNode: ArchCanvasNode,
  toNode: ArchCanvasNode,
): { readonly pathD: string; readonly labelX: number; readonly labelY: number } {
  const dx = toNode.x - fromNode.x;
  const dy = toNode.y - fromNode.y;
  const dist = Math.hypot(dx, dy) || 1;
  const unitX = dx / dist;
  const unitY = dy / dist;

  //M 根据起点终点方向做适度端点回缩，避免箭头扎进节点文字内。
  const startInset = getEdgeInset(fromNode.shape, unitX, unitY);
  const endInset = getEdgeInset(toNode.shape, -unitX, -unitY) + 6;

  const startX = fromNode.x + unitX * startInset;
  const startY = fromNode.y + unitY * startInset;
  const endX = toNode.x - unitX * endInset;
  const endY = toNode.y - unitY * endInset;

  const midX = (startX + endX) / 2;
  const midY = (startY + endY) / 2;

  //M 对角跨层长连线加入温和弧度，减少连线重叠。
  let curveOffset = 0;
  if (Math.abs(dx) > 140 && Math.abs(dy) > 120) {
    curveOffset = 28;
    if (dx < 0) {
      curveOffset = -28;
    }
  }

  const ctrlX = midX + curveOffset;
  const ctrlY = midY;
  const pathD = `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`;

  return {
    pathD,
    labelX: (startX + 2 * ctrlX + endX) / 4,
    labelY: (startY + 2 * ctrlY + endY) / 4,
  };
}

/**
 * 按节点形状估算连线起止回缩半径。
 * @param shape 节点形状。
 * @param dirX 单位方向 X。
 * @param dirY 单位方向 Y。
 * @returns 回缩像素长度。
 */
function getEdgeInset(shape: ArchCanvasNode['shape'], dirX: number, dirY: number): number {
  const absX = Math.abs(dirX);
  const absY = Math.abs(dirY);
  if (shape === 'service') {
    return absX * SERVICE_HALF_W * 0.88 + absY * SERVICE_HALF_H * 1.02;
  }
  if (shape === 'event') {
    return absX * DIAMOND_HALF_W * 0.85 + absY * DIAMOND_HALF_H * 0.95;
  }

  return absX * TRIANGLE_HALF_W * 0.72 + absY * TRIANGLE_HALF_H * 0.98;
}

/**
 * 计算当前步骤相对上一步骤的变量 Diff 列表。
 * @param currentStep 当前步骤。
 * @param prevStep 上一步骤（首步为 undefined）。
 * @returns 变量 Diff 行列表。
 */
function buildVariableDiffRows(
  currentStep: ArchScenarioStep,
  prevStep: ArchScenarioStep | undefined,
): readonly VariableDiffRow[] {
  const changedSet = new Set(currentStep.changedKeys);
  const rows: VariableDiffRow[] = [];

  for (const [varKey, currentVal] of Object.entries(currentStep.variables)) {
    let prevVal: string | null = null;
    if (prevStep !== undefined && Object.prototype.hasOwnProperty.call(prevStep.variables, varKey)) {
      prevVal = prevStep.variables[varKey] ?? null;
    }

    let diffKind: VariableDiffRow['diffKind'] = 'unchanged';
    if (changedSet.has(varKey)) {
      diffKind = 'changed';
      if (prevVal === null || prevVal === '—' || prevVal === '[]' || prevVal === '{}' || prevVal === '0') {
        diffKind = 'new';
      }
    }

    rows.push({
      key: varKey,
      currentValue: currentVal,
      previousValue: prevVal,
      diffKind,
    });
  }

  return rows;
}

/**
 * 获取节点色调类名，用于区分正常、成功、警告与红线拦截脉冲颜色。
 * @param tone 步骤色调。
 * @returns CSS 语义修饰类。
 */
function getToneClassName(tone: ArchScenarioStep['tone']): string {
  if (tone === 'success') return 'tone-success';
  if (tone === 'warn') return 'tone-warn';
  if (tone === 'danger') return 'tone-danger';

  return 'tone-normal';
}

/**
 * 获取连线对应的箭头 marker URL。
 * @param isActive 是否处于本步流动激活态。
 * @param isVisited 是否曾走过。
 * @param variant 连线语义类型。
 * @returns SVG marker-end 引用。
 */
function getEdgeMarkerUrl(
  isActive: boolean,
  isVisited: boolean,
  variant: ArchCanvasEdge['variant'],
): string {
  if (isActive && variant === 'danger') return 'url(#pg-arrow-danger)';
  if (isActive && variant === 'warn') return 'url(#pg-arrow-warn)';
  if (isActive) return 'url(#pg-arrow-active)';
  if (isVisited) return 'url(#pg-arrow-visited)';

  return 'url(#pg-arrow-idle)';
}

/**
 * 渲染单个多形状 SVG 架构节点（方块 / 菱形 / 三角形）。
 * @param renderInput 节点渲染所需参数。
 * @returns SVG `<g>` 元素。
 */
function renderArchSvgNode(renderInput: {
  readonly node: ArchCanvasNode;
  readonly visualState: NodeVisualState;
  readonly activeTone: ArchScenarioStep['tone'];
  readonly onClickNode: (nodeId: string) => void;
}): React.JSX.Element {
  const { node, visualState, activeTone, onClickNode } = renderInput;
  const toneClass = getToneClassName(activeTone);
  const groupClasses = `pg-svg-node state-${visualState} shape-${node.shape} ${toneClass}`;

  let shapeGeometry: React.JSX.Element;
  let pulseGeometry: React.JSX.Element | null = null;
  let titleY = node.y - 4;
  let subtitleY = node.y + 13;
  let badgeY = node.y - SERVICE_HALF_H - 6;

  if (node.shape === 'service') {
    const rectX = node.x - SERVICE_HALF_W;
    const rectY = node.y - SERVICE_HALF_H;
    const rectW = SERVICE_HALF_W * 2;
    const rectH = SERVICE_HALF_H * 2;
    shapeGeometry = (
      <rect className="pg-node-shape" x={rectX} y={rectY} width={rectW} height={rectH} rx={12} />
    );
    if (visualState === 'active') {
      pulseGeometry = (
        <rect
          className="pg-node-pulse"
          x={rectX - 5}
          y={rectY - 5}
          width={rectW + 10}
          height={rectH + 10}
          rx={16}
        />
      );
    }
  }

  if (node.shape === 'event') {
    const pts = `${node.x},${node.y - DIAMOND_HALF_H} ${node.x + DIAMOND_HALF_W},${node.y} ${node.x},${node.y + DIAMOND_HALF_H} ${node.x - DIAMOND_HALF_W},${node.y}`;
    shapeGeometry = <polygon className="pg-node-shape" points={pts} />;
    badgeY = node.y - DIAMOND_HALF_H - 6;
    if (visualState === 'active') {
      const pPts = `${node.x},${node.y - DIAMOND_HALF_H - 6} ${node.x + DIAMOND_HALF_W + 7},${node.y} ${node.x},${node.y + DIAMOND_HALF_H + 6} ${node.x - DIAMOND_HALF_W - 7},${node.y}`;
      pulseGeometry = <polygon className="pg-node-pulse" points={pPts} />;
    }
  }

  if (node.shape === 'decision') {
    const topY = node.y - TRIANGLE_HALF_H;
    const botY = node.y + TRIANGLE_HALF_H;
    const pts = `${node.x},${topY} ${node.x + TRIANGLE_HALF_W},${botY} ${node.x - TRIANGLE_HALF_W},${botY}`;
    shapeGeometry = <polygon className="pg-node-shape" points={pts} strokeLinejoin="round" />;
    titleY = node.y + 7;
    subtitleY = node.y + 22;
    badgeY = topY - 6;
    if (visualState === 'active') {
      const pPts = `${node.x},${topY - 7} ${node.x + TRIANGLE_HALF_W + 8},${botY + 5} ${node.x - TRIANGLE_HALF_W - 8},${botY + 5}`;
      pulseGeometry = <polygon className="pg-node-pulse" points={pPts} strokeLinejoin="round" />;
    }
  }

  return (
    <g
      key={node.id}
      className={groupClasses}
      role="button"
      tabIndex={0}
      aria-label={`${node.label}：${node.subtitle}`}
      onClick={() => onClickNode(node.id)}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onClickNode(node.id);
        }
      }}
    >
      {pulseGeometry}
      {shapeGeometry!}
      <text className="pg-node-tag" x={node.x} y={badgeY} textAnchor="middle">
        {node.layerTag}
      </text>
      <text className="pg-node-title" x={node.x} y={titleY} textAnchor="middle">
        {node.label}
      </text>
      <text className="pg-node-sub" x={node.x} y={subtitleY} textAnchor="middle">
        {node.subtitle}
      </text>
    </g>
  );
}

/**
 * 渲染单条变量 Diff 表格行，显式展示中文名称、真实源码模块与变量符号、大白话用途，并对新增/变更项高亮 Diff。
 * @param row 变量 Diff 行数据。
 * @returns JSX 列表项。
 */
function renderVariableDiffRow(row: VariableDiffRow): React.JSX.Element {
  const rowClasses = `pg-var-row diff-${row.diffKind}`;
  const varMeta = dataMod.ARCH_VARIABLE_META[row.key];

  let badgeElement: React.JSX.Element | null = null;
  if (row.diffKind === 'new') {
    badgeElement = <span className="pg-diff-badge badge-new">NEW</span>;
  }
  if (row.diffKind === 'changed') {
    badgeElement = <span className="pg-diff-badge badge-changed">CHANGED</span>;
  }

  const showTransition =
    row.diffKind === 'changed' &&
    row.previousValue !== null &&
    row.previousValue !== row.currentValue;

  return (
    <div key={row.key} className={rowClasses}>
      <div className="pg-var-head">
        <div className="pg-var-title-group">
          {varMeta !== undefined && <span className="pg-var-label">{varMeta.label}</span>}
          <code className="pg-var-key">{row.key}</code>
        </div>
        {badgeElement}
      </div>
      {varMeta !== undefined && (
        <div className="pg-var-origin">
          <code className="pg-var-module">{varMeta.modulePath}</code>
          <span className="pg-var-sep">·</span>
          <code className="pg-var-symbol">{varMeta.symbolName}</code>
        </div>
      )}
      {varMeta !== undefined && <div className="pg-var-purpose">{varMeta.purpose}</div>}
      {showTransition && (
        <div className="pg-var-diff-prev">
          <span className="pg-var-old">{row.previousValue}</span>
          <span className="pg-var-arrow">→</span>
        </div>
      )}
      <div className="pg-var-val">{row.currentValue}</div>
    </div>
  );
}

/**
 * 形态 A 主组件：互动架构点亮画布 + 场景/分支切换 + 播控条 + 右侧实时变量 Diff 面板。
 * @param props 组件属性。
 * @returns 形态 A 完整工作区视图。
 */
export function ArchCanvasMode(props: ArchCanvasModeProps): React.JSX.Element {
  const [scenarioId, setScenarioId] = React.useState<string>('boot-dag');
  const [branchId, setBranchId] = React.useState<string>('boot-main');
  const [stepIndex, setStepIndex] = React.useState<number>(0);
  const [isPlaying, setIsPlaying] = React.useState<boolean>(false);
  const [jumpNotice, setJumpNotice] = React.useState<string | null>(null);

  const scenario = getScenarioById(scenarioId);
  const activeBranch = getBranchById(scenario, branchId);
  const totalSteps = activeBranch.steps.length;
  const clampedStepIndex = Math.min(stepIndex, Math.max(0, totalSteps - 1));
  const currentStep = activeBranch.steps[clampedStepIndex] as ArchScenarioStep;
  let prevStep: ArchScenarioStep | undefined = undefined;
  if (clampedStepIndex > 0) {
    prevStep = activeBranch.steps[clampedStepIndex - 1];
  }

  //M 自动播放定时器：每 1.9 秒推进下一步，到终点自动暂停。
  React.useEffect(() => {
    if (!isPlaying) return undefined;

    const timerId = window.setInterval(() => {
      setStepIndex((prevIdx) => {
        if (prevIdx >= totalSteps - 1) {
          setIsPlaying(false);
          return prevIdx;
        }
        return prevIdx + 1;
      });
    }, 1900);

    return () => {
      window.clearInterval(timerId);
    };
  }, [isPlaying, totalSteps]);

  //M 切换场景时同步重置分支与步骤。
  const handleSelectScenario = (nextScenarioId: string): void => {
    const nextScenario = getScenarioById(nextScenarioId);
    const defaultBranch = nextScenario.branches[0] as ArchScenarioBranch;
    setScenarioId(nextScenario.id);
    setBranchId(defaultBranch.id);
    setStepIndex(0);
    setIsPlaying(false);
    setJumpNotice(null);
  };

  //M 切换分支时尽量保持在决策分岔前后的可视进度，并清除旧提示。
  const handleSelectBranch = (nextBranchId: string): void => {
    const targetBranch = getBranchById(scenario, nextBranchId);
    setBranchId(targetBranch.id);
    setIsPlaying(false);
    setJumpNotice(null);
    setStepIndex((prevIdx) => {
      if (prevIdx >= targetBranch.steps.length) {
        return targetBranch.steps.length - 1;
      }
      return prevIdx;
    });
  };

  //M 点击任意 SVG 节点直接跳转到激活它的步骤。
  const handleNodeClick = (nodeId: string): void => {
    setIsPlaying(false);
    for (let idx = 0; idx < activeBranch.steps.length; idx += 1) {
      const candidateStep = activeBranch.steps[idx];
      if (candidateStep !== undefined && candidateStep.activeNodeIds.includes(nodeId)) {
        setStepIndex(idx);
        setJumpNotice(null);
        return;
      }
    }
    setJumpNotice(`当前「${activeBranch.label}」未经过该节点（已被安全跳过），可切换上方分支体验！`);
  };

  const handleTogglePlay = (): void => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (clampedStepIndex >= totalSteps - 1) {
      setStepIndex(0);
    }
    setIsPlaying(true);
  };

  const nodeLookup = new Map<string, ArchCanvasNode>();
  for (const node of scenario.nodes) {
    nodeLookup.set(node.id, node);
  }

  const activeNodeSet = new Set(currentStep.activeNodeIds);
  const activeEdgeSet = new Set(currentStep.activeEdgeIds);
  const visitedSets = getVisitedSets(activeBranch.steps, clampedStepIndex);
  const diffRows = buildVariableDiffRows(currentStep, prevStep);
  const showBranches = scenario.branches.length > 1;
  const playLabel = getPlayButtonLabel(isPlaying);
  const progressPercent = Math.round(((clampedStepIndex + 1) / Math.max(1, totalSteps)) * 100);

  return (
    <div className={`pg-arch-layout theme-${props.activeTheme}`}>
      {/* 左侧主画布工作区 */}
      <section className="pg-arch-main">
        {/* 顶部场景切换 + 分支切换 + 图例栏 */}
        <div className="pg-arch-toolbar">
          <div className="pg-scenario-tabs" role="tablist" aria-label="架构学习场景切换">
            {dataMod.ARCH_SCENARIOS.map((itemScenario) => {
              let tabClass = 'pg-scenario-tab';
              if (itemScenario.id === scenario.id) {
                tabClass = 'pg-scenario-tab is-active';
              }
              return (
                <button
                  key={itemScenario.id}
                  type="button"
                  role="tab"
                  aria-selected={itemScenario.id === scenario.id}
                  className={tabClass}
                  onClick={() => handleSelectScenario(itemScenario.id)}
                >
                  {itemScenario.shortLabel}
                </button>
              );
            })}
          </div>

          <div className="pg-shape-legend" aria-label="画布图形图例">
            <span className="pg-legend-item">
              <span className="pg-legend-glyph glyph-rect" />
              插件 / 服务
            </span>
            <span className="pg-legend-item">
              <span className="pg-legend-glyph glyph-diamond" />
              事件 / 四关口
            </span>
            <span className="pg-legend-item">
              <span className="pg-legend-glyph glyph-tri" />
              判断 / 安全闸门
            </span>
          </div>
        </div>

        {/* 多分支切换胶囊条（场景 2 显示） */}
        {showBranches && (
          <div className="pg-branch-bar" role="group" aria-label="执行分支切换">
            <span className="pg-branch-caption">实时分支切换：</span>
            {scenario.branches.map((branchItem) => {
              let btnClass = `pg-branch-pill tone-${branchItem.tone}`;
              if (branchItem.id === activeBranch.id) {
                btnClass = `${btnClass} is-active`;
              }
              return (
                <button
                  key={branchItem.id}
                  type="button"
                  className={btnClass}
                  onClick={() => handleSelectBranch(branchItem.id)}
                >
                  <span>{branchItem.label}</span>
                  <span className="pg-branch-badge">{branchItem.badge}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* 响应式 SVG 架构点亮画布 */}
        <div className="pg-canvas-stage">
          {jumpNotice !== null && <div className="pg-jump-toast">{jumpNotice}</div>}
          <svg
            className="pg-arch-svg"
            viewBox={`0 0 ${SVG_VIEWBOX_WIDTH} ${SVG_VIEWBOX_HEIGHT}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label={scenario.title}
          >
            <defs>
              <marker
                id="pg-arrow-idle"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="pg-marker-idle" />
              </marker>
              <marker
                id="pg-arrow-visited"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="pg-marker-visited" />
              </marker>
              <marker
                id="pg-arrow-active"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="pg-marker-active" />
              </marker>
              <marker
                id="pg-arrow-warn"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="pg-marker-warn" />
              </marker>
              <marker
                id="pg-arrow-danger"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="pg-marker-danger" />
              </marker>
            </defs>

            {/* 背景分层淡网格辅助线（仅场景 1 显示 5 层参考带） */}
            {scenario.id === 'boot-dag' && (
              <g className="pg-layer-bands" aria-hidden="true">
                <text x="16" y="166" className="pg-layer-band-label">
                  L0 底座
                </text>
                <text x="16" y="258" className="pg-layer-band-label">
                  L1 安全配置
                </text>
                <text x="16" y="350" className="pg-layer-band-label">
                  L2 能力层
                </text>
                <text x="16" y="442" className="pg-layer-band-label">
                  L3 核心层
                </text>
                <text x="16" y="528" className="pg-layer-band-label">
                  L4 接入层
                </text>
              </g>
            )}

            {/* 渲染有向连线 */}
            <g className="pg-svg-edges">
              {scenario.edges.map((edgeItem) => {
                const fromNode = nodeLookup.get(edgeItem.from);
                const toNode = nodeLookup.get(edgeItem.to);
                if (fromNode === undefined || toNode === undefined) return null;

                const isActive = activeEdgeSet.has(edgeItem.id);
                const isVisited = visitedSets.edges.has(edgeItem.id);
                const geom = buildEdgeGeometry(fromNode, toNode);
                const markerEnd = getEdgeMarkerUrl(isActive, isVisited, edgeItem.variant);

                let edgeClass = 'pg-edge-path state-unvisited';
                if (isVisited) {
                  edgeClass = 'pg-edge-path state-visited';
                }
                if (isActive) {
                  edgeClass = `pg-edge-path state-active variant-${edgeItem.variant ?? 'normal'}`;
                }

                return (
                  <g key={edgeItem.id} className="pg-edge-group">
                    <path d={geom.pathD} className={edgeClass} markerEnd={markerEnd} fill="none" />
                    {edgeItem.label !== undefined && (
                      <text
                        x={geom.labelX}
                        y={geom.labelY - 6}
                        textAnchor="middle"
                        className={getEdgeLabelClass(isActive, isVisited, edgeItem.variant)}
                      >
                        {edgeItem.label}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>

            {/* 渲染多形状交互节点 */}
            <g className="pg-svg-nodes">
              {scenario.nodes.map((nodeItem) =>
                renderArchSvgNode({
                  node: nodeItem,
                  visualState: getNodeVisualState(nodeItem.id, activeNodeSet, visitedSets.nodes),
                  activeTone: currentStep.tone,
                  onClickNode: handleNodeClick,
                }),
              )}
            </g>
          </svg>
        </div>

        {/* 底部播控条与交互步进进度 */}
        <div className="pg-playback-bar">
          <div className="pg-playback-controls">
            <button
              type="button"
              className="pg-btn pg-btn-ghost"
              onClick={() => {
                setIsPlaying(false);
                setStepIndex(0);
                setJumpNotice(null);
              }}
            >
              ⏮ 重置
            </button>
            <button
              type="button"
              className="pg-btn pg-btn-ghost"
              disabled={clampedStepIndex <= 0}
              onClick={() => {
                setIsPlaying(false);
                setStepIndex((prevIdx) => Math.max(0, prevIdx - 1));
                setJumpNotice(null);
              }}
            >
              ◀ 上一步
            </button>
            <button
              type="button"
              className="pg-btn pg-btn-primary"
              onClick={handleTogglePlay}
            >
              {playLabel}
            </button>
            <button
              type="button"
              className="pg-btn pg-btn-ghost"
              disabled={clampedStepIndex >= totalSteps - 1}
              onClick={() => {
                setIsPlaying(false);
                setStepIndex((prevIdx) => Math.min(totalSteps - 1, prevIdx + 1));
                setJumpNotice(null);
              }}
            >
              下一步 ▶
            </button>
          </div>

          <div className="pg-step-scrubber" aria-label="步骤进度条">
            <div className="pg-step-dots">
              {activeBranch.steps.map((stepObj, idx) => {
                let dotClass = 'pg-step-dot';
                if (idx < clampedStepIndex) {
                  dotClass = 'pg-step-dot is-done';
                }
                if (idx === clampedStepIndex) {
                  dotClass = `pg-step-dot is-current ${getToneClassName(stepObj.tone)}`;
                }
                return (
                  <button
                    key={stepObj.stepNumber}
                    type="button"
                    className={dotClass}
                    title={`第 ${stepObj.stepNumber} 步：${stepObj.title}`}
                    onClick={() => {
                      setIsPlaying(false);
                      setStepIndex(idx);
                      setJumpNotice(null);
                    }}
                  >
                    {stepObj.stepNumber}
                  </button>
                );
              })}
            </div>
            <div className="pg-progress-meta">
              <span>
                Step {clampedStepIndex + 1} / {totalSteps}
              </span>
              <span className="pg-progress-pct">{progressPercent}%</span>
            </div>
          </div>
        </div>
      </section>

      {/* 右侧：实时变量与状态 Diff 透视面板 */}
      <aside className="pg-arch-inspector" aria-label="实时变量与状态 Diff 透视面板">
        <div className={`pg-step-card ${getToneClassName(currentStep.tone)}`}>
          <div className="pg-step-card-top">
            <span className="pg-step-pill">
              第 {currentStep.stepNumber} / {totalSteps} 步
            </span>
            <span className="pg-role-pill">{currentStep.roleLabel}</span>
          </div>
          <h2 className="pg-step-title">{currentStep.title}</h2>
          {currentStep.commandPreview !== undefined && (
            <div className="pg-step-cmd" title="真实启动命令 / 核心调用">
              <span className="pg-step-cmd-prompt">$</span>
              <code>{currentStep.commandPreview}</code>
            </div>
          )}
          <p className="pg-step-summary">{currentStep.summary}</p>
          <div className="pg-step-tip">💡 提示：点击画布上任意节点可直接跳转到对应步骤。</div>
        </div>

        <div className="pg-inspector-head">
          <h3>运行时变量与 Diff 透视</h3>
          <span className="pg-changed-count">本步变更 {currentStep.changedKeys.length} 项</span>
        </div>

        <div className="pg-var-list">{diffRows.map((row) => renderVariableDiffRow(row))}</div>
      </aside>
    </div>
  );
}

/**
 * 获取播放/暂停按钮文案。
 * @param isPlaying 当前是否处于自动播放中。
 * @returns 按钮展示文案。
 */
function getPlayButtonLabel(isPlaying: boolean): string {
  if (isPlaying) return '⏸ 暂停';

  return '▶ 自动播放';
}

/**
 * 获取连线标签的 CSS 类名。
 * @param isActive 连线是否处于本步激活态。
 * @param isVisited 连线是否已走过。
 * @param variant 连线语义变体。
 * @returns 类名字符串。
 */
function getEdgeLabelClass(
  isActive: boolean,
  isVisited: boolean,
  variant: ArchCanvasEdge['variant'],
): string {
  if (isActive) return `pg-edge-label is-active variant-${variant ?? 'normal'}`;
  if (isVisited) return 'pg-edge-label is-visited';

  return 'pg-edge-label';
}
