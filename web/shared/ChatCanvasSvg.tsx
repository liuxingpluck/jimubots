/**
 * 积木 AI 聊天内嵌交互画布原生 SVG 渲染组件（ChatCanvasSvg，归属 web/shared/）：
 * 1. 纯 React 19 + 原生 SVG 实现思维导图（分级配色卡片 + 平滑贝塞尔连线 + 连接锚点）与
 *    流程图（start 胶囊 / decision 切角菱形 / step 圆角卡片 / end 双环收口 + 有向箭头 + 边标签徽章）；
 * 2. 使用 react.useId() 生成实例隔离的 SVG 箭头 marker ID，彻底防止同屏多个画布互相冲突；
 * 3. 完整依赖 Sass CSS 变量令牌，无缝适配 dark-tech（默认）与 light 双主题；
 * 4. 挂载方：web/shared/ChatCanvasCard.tsx。
 */
import * as react from 'react';
import type * as canvasTypes from '../types/CanvasTypes.ts';

/** 思维导图一级分支循环视觉配色槽位总数。 */
const BRANCH_PALETTE_SLOTS = 4;

/** 流程图连线标签徽章固定像素高度。 */
const EDGE_LABEL_HEIGHT = 22;

/** 原生 SVG 画布渲染组件属性契约。 */
export interface ChatCanvasSvgProps {
  /** 纯函数排版引擎生成的节点、连线与包围盒结果。 */
  readonly layout: canvasTypes.ChatCanvasLayoutResult;
  /** 当前画布平移偏移与缩放倍率状态。 */
  readonly viewport: canvasTypes.CanvasViewportState;
}

/**
 * 计算流程图条件判断节点（decision）的切角菱形六边形 SVG 顶点序列。
 * @param node 已定坐标的画布节点几何信息。
 * @returns 供 SVG polygon points 使用的顶点坐标字符串。
 */
function buildDecisionPolygonPoints(node: canvasTypes.CanvasLayoutNode): string {
  /** 左右切角横向深度（小节点趋近菱形，宽节点保持优雅切角不挤压中文文案）。 */
  const cut = Math.min(20, Math.round(node.height * 0.42));
  const left = node.x;
  const right = node.x + node.width;
  const top = node.y;
  const bottom = node.y + node.height;
  const midY = Math.round(node.y + node.height / 2);

  return [
    `${String(left + cut)},${String(top)}`,
    `${String(right - cut)},${String(top)}`,
    `${String(right)},${String(midY)}`,
    `${String(right - cut)},${String(bottom)}`,
    `${String(left + cut)},${String(bottom)}`,
    `${String(left)},${String(midY)}`,
  ].join(' ');
}

/**
 * 组装单个画布节点的语义 CSS 类名（区分导图层级分支色与流程图四种节点样式）。
 * @param node 排版节点对象。
 * @returns 空格分隔的节点类名字符串。
 */
function buildNodeClassName(node: canvasTypes.CanvasLayoutNode): string {
  let cls = `jb-canvas-node jb-canvas-node--${node.variant}`;
  if (node.branchIndex >= 0) {
    const slot = node.branchIndex % BRANCH_PALETTE_SLOTS;
    cls += ` jb-canvas-node--b${String(slot)}`;
  }
  return cls;
}

/**
 * 渲染单个画布节点的几何外形（胶囊 / 切角菱形 / 圆角卡片 / 双环终态）。
 * @param input 包含单个节点几何信息的对象。
 * @returns 对应外形 SVG 元素。
 */
function renderNodeShape(input: {
  /** 待渲染外形的画布节点。 */
  readonly node: canvasTypes.CanvasLayoutNode;
}): react.JSX.Element {

  //==========================================================
  //  1. 分支渲染决策菱形与起终点胶囊外形
  //==========================================================
  const { node } = input;

  if (node.variant === 'decision') {
    return (
      <polygon
        points={buildDecisionPolygonPoints(node)}
        className="jb-canvas-node__shape"
      />
    );
  }

  if (node.variant === 'start') {
    const pillRadius = Math.round(node.height / 2);
    return (
      <rect
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={pillRadius}
        ry={pillRadius}
        className="jb-canvas-node__shape"
      />
    );
  }

  //==========================================================
  //  2. 补齐终态双环边框与常规圆角卡片矩形
  //==========================================================
  if (node.variant === 'end') {
    const pillRadius = Math.round(node.height / 2);
    const innerRadius = Math.max(4, Math.round((node.height - 7) / 2));
    return (
      <>
        <rect
          x={node.x}
          y={node.y}
          width={node.width}
          height={node.height}
          rx={pillRadius}
          ry={pillRadius}
          className="jb-canvas-node__shape"
        />
        <rect
          x={node.x + 3.5}
          y={node.y + 3.5}
          width={Math.max(8, node.width - 7)}
          height={Math.max(8, node.height - 7)}
          rx={innerRadius}
          ry={innerRadius}
          className="jb-canvas-node__inner-ring"
        />
      </>
    );
  }

  let cornerRadius = 9;
  if (node.variant === 'root') {
    cornerRadius = 13;
  }
  return (
    <rect
      x={node.x}
      y={node.y}
      width={node.width}
      height={node.height}
      rx={cornerRadius}
      ry={cornerRadius}
      className="jb-canvas-node__shape"
    />
  );
}

/**
 * 渲染纯原生 SVG 思维导图与流程图图形层（含箭头定义、连线层、节点层与顶层边标签徽章层）。
 * 挂载方：web/shared/ChatCanvasCard.tsx。
 * @param props 布局结果与当前视口变换参数。
 * @returns 原生 SVG 图形 JSX 元素。
 */
export function ChatCanvasSvg(props: ChatCanvasSvgProps): react.JSX.Element {

  //==========================================================
  //  1. 生成当前组件实例隔离的 SVG 箭头 marker ID 与世界变换矩阵
  //==========================================================
  /** 经清洗的 React 唯一 ID，防止同页面多张画布的箭头引用冲突。 */
  const rawUid = react.useId().replace(/[^a-zA-Z0-9_-]/gu, '');
  /** 流程图常规前向连线箭头 marker ID。 */
  const forwardArrowId = `jb-canvas-arr-${rawUid}`;
  /** 流程图回边连线强调箭头 marker ID。 */
  const backArrowId = `jb-canvas-back-${rawUid}`;

  const { layout, viewport } = props;
  /** 世界坐标系平移与缩放 SVG transform 字符串。 */
  const worldTransform =
    `translate(${String(viewport.x)}, ${String(viewport.y)}) `
    + `scale(${String(viewport.scale)})`;

  /** 带有非空标签的连线子集（在最顶层绘制，防止被其他连线遮挡）。 */
  const labeledEdges = layout.edges.filter((edge) => edge.label.length > 0);

  //==========================================================
  //  2. 分层渲染 SVG 箭头定义、贝塞尔连线层、节点卡片层与边标签层
  //==========================================================
  return (
    <svg
      className="jb-canvas-svg"
      width="100%"
      height="100%"
      role="img"
      aria-label={layout.title}
    >
      <defs>
        <marker
          id={forwardArrowId}
          viewBox="0 0 10 8"
          refX="8.5"
          refY="4"
          markerWidth="8"
          markerHeight="7"
          orient="auto"
        >
          <path d="M 0 0.8 L 9 4 L 0 7.2 Z" className="jb-canvas-arrow jb-canvas-arrow--forward" />
        </marker>
        <marker
          id={backArrowId}
          viewBox="0 0 10 8"
          refX="8.5"
          refY="4"
          markerWidth="8"
          markerHeight="7"
          orient="auto"
        >
          <path d="M 0 0.8 L 9 4 L 0 7.2 Z" className="jb-canvas-arrow jb-canvas-arrow--back" />
        </marker>
      </defs>

      <g transform={worldTransform}>
        <g className="jb-canvas-svg__edges">
          {layout.edges.map((edge) => {
            let edgeClass = 'jb-canvas-edge';
            if (layout.kind === 'mindmap') {
              edgeClass += ' jb-canvas-edge--mindmap';
              if (edge.depth === 0) {
                edgeClass += ' jb-canvas-edge--root-link';
              }
            }
            if (layout.kind === 'flowchart') {
              edgeClass += ' jb-canvas-edge--flow';
            }
            if (edge.isBackEdge) {
              edgeClass += ' jb-canvas-edge--back';
            }

            let markerEnd: string | undefined;
            if (edge.hasArrow) {
              markerEnd = `url(#${forwardArrowId})`;
              if (edge.isBackEdge) {
                markerEnd = `url(#${backArrowId})`;
              }
            }

            return (
              <g key={edge.id}>
                <path d={edge.pathD} className={edgeClass} markerEnd={markerEnd} />
                {layout.kind === 'mindmap' && (
                  <>
                    <circle cx={edge.startX} cy={edge.startY} r={2.6} className="jb-canvas-anchor-dot" />
                    <circle cx={edge.endX} cy={edge.endY} r={2.6} className="jb-canvas-anchor-dot" />
                  </>
                )}
              </g>
            );
          })}
        </g>

        <g className="jb-canvas-svg__nodes">
          {layout.nodes.map((node) => {
            const centerX = Math.round(node.x + node.width / 2);
            const centerY = node.y + node.height / 2;
            const totalTextH = node.lines.length * node.lineHeight;
            const firstLineY = centerY - totalTextH / 2 + node.lineHeight / 2;

            return (
              <g key={node.id} className={buildNodeClassName(node)}>
                <title>{node.label}</title>
                {renderNodeShape({ node })}
                <text
                  className="jb-canvas-node__text"
                  fontSize={node.fontSize}
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  {node.lines.map((line, idx) => (
                    <tspan
                      key={`${node.id}-l${String(idx)}`}
                      x={centerX}
                      y={Math.round(firstLineY + idx * node.lineHeight)}
                    >
                      {line}
                    </tspan>
                  ))}
                </text>
              </g>
            );
          })}
        </g>

        {labeledEdges.length > 0 && (
          <g className="jb-canvas-svg__edge-labels">
            {labeledEdges.map((edge) => {
              let labelGroupClass = 'jb-canvas-edge-label';
              if (edge.isBackEdge) {
                labelGroupClass += ' jb-canvas-edge-label--back';
              }
              return (
                <g key={`${edge.id}-lbl`} className={labelGroupClass}>
                  <rect
                    x={Math.round(edge.labelX - edge.labelWidth / 2)}
                    y={Math.round(edge.labelY - EDGE_LABEL_HEIGHT / 2)}
                    width={edge.labelWidth}
                    height={EDGE_LABEL_HEIGHT}
                    rx={EDGE_LABEL_HEIGHT / 2}
                    ry={EDGE_LABEL_HEIGHT / 2}
                    className="jb-canvas-edge-label__bg"
                  />
                  <text
                    x={edge.labelX}
                    y={edge.labelY}
                    textAnchor="middle"
                    dominantBaseline="central"
                    className="jb-canvas-edge-label__text"
                  >
                    {edge.label}
                  </text>
                </g>
              );
            })}
          </g>
        )}
      </g>
    </svg>
  );
}
