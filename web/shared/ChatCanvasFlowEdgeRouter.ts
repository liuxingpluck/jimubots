/**
 * 积木 AI 聊天内嵌流程图有向连线路径路由模块（ChatCanvasFlowEdgeRouter，归属 web/shared/）：
 * 1. 计算三次贝塞尔曲线中点坐标与边标签徽章宽度，使“是/否/重试”等边标签精准落在曲线正中；
 * 2. 分别处理正常下行连线、跨层节点遮挡右侧外绕、同层横向弧线与向上折返回边外绕路径；
 * 3. 调用方：web/shared/ChatCanvasFlowLayout.ts。
 */
import type * as canvasTypes from '../types/CanvasTypes.ts';
import * as parser from './ChatCanvasParser.ts';

/** 流程图连线绕行过程中共享的可变右边界与外绕通道槽位状态。 */
export interface FlowEdgeRouteState {
  /** 全部节点最右缘基准横坐标（固定不变，消除多回边与绕行边二次外推膨胀）。 */
  readonly baseNodeRight: number;
  /** 当前图形及全部已路由曲线的最右横坐标（含外绕弧线与标签徽章）。 */
  maxContentRight: number;
  /** 当前图形及全部已路由曲线的最顶纵坐标（用于保护画布顶部留白）。 */
  minContentTop: number;
  /** 已分配的回边右侧外绕通道计数（防多条回边叠线）。 */
  backEdgeSlot: number;
  /** 已分配的跨层遮挡外绕通道计数（防多条跨层线叠线）。 */
  skipEdgeSlot: number;
  /** 已分配的同层跨节点上拱弧线计数（防多条跨节点弧线叠线）。 */
  sameLayerSkipSlot: number;
}

/**
 * 计算三次贝塞尔曲线在参数 t 处的坐标点（用于精准落位连线中点标签徽章）。
 * @param input 四个控制点坐标与插值参数 t。
 * @returns 曲线上对应 t 位置的坐标。
 */
function evalCubicBezierPoint(input: {
  /** 起点横坐标。 */
  readonly x0: number;
  /** 起点纵坐标。 */
  readonly y0: number;
  /** 控制点 1 横坐标。 */
  readonly x1: number;
  /** 控制点 1 纵坐标。 */
  readonly y1: number;
  /** 控制点 2 横坐标。 */
  readonly x2: number;
  /** 控制点 2 纵坐标。 */
  readonly y2: number;
  /** 终点横坐标。 */
  readonly x3: number;
  /** 终点纵坐标。 */
  readonly y3: number;
  /** 插值参数 t（取值 0 ~ 1）。 */
  readonly t: number;
}): {
  /** 插值点横坐标。 */
  readonly x: number;
  /** 插值点纵坐标。 */
  readonly y: number;
} {
  const mt = 1 - input.t;
  const mt2 = mt * mt;
  const mt3 = mt2 * mt;
  const t2 = input.t * input.t;
  const t3 = t2 * input.t;
  const x = mt3 * input.x0 + 3 * mt2 * input.t * input.x1 + 3 * mt * t2 * input.x2 + t3 * input.x3;
  const y = mt3 * input.y0 + 3 * mt2 * input.t * input.y1 + 3 * mt * t2 * input.y2 + t3 * input.y3;
  return { x: Math.round(x), y: Math.round(y) };
}

/**
 * 估算连线标签徽章像素宽度（用于徽章渲染与包围盒防裁切计算）。
 * @param label 连线标签文案。
 * @returns 徽章像素宽度（空标签返回 0）。
 */
function measureEdgeLabelWidth(label: string): number {
  if (label.length === 0) return 0;

  return Math.max(30, Math.ceil(parser.measureLineUnits({ text: label }) * 11.5) + 16);
}

/**
 * 构建单条流程图有向连线的贝塞尔路径、标签落点与右侧边界扩张量。
 * 调用方：web/shared/ChatCanvasFlowLayout.ts。
 * @param input 连线序号、起止节点、是否回边、全量节点及当前右侧槽位上下文。
 * @returns 已排版的连线对象。
 */
export function buildFlowchartEdge(input: {
  /** 连线序号。 */
  readonly idx: number;
  /** 原始连线规范。 */
  readonly edge: canvasTypes.FlowchartEdgeSpec;
  /** 起点已定坐标节点。 */
  readonly src: canvasTypes.CanvasLayoutNode;
  /** 终点已定坐标节点。 */
  readonly dst: canvasTypes.CanvasLayoutNode;
  /** 是否属于向上折返的回边。 */
  readonly isBack: boolean;
  /** 全部已定坐标流程图节点（用于跨层遮挡检测）。 */
  readonly allNodes: readonly canvasTypes.CanvasLayoutNode[];
  /** 可变边界与绕行槽位上下文。 */
  readonly routeState: FlowEdgeRouteState;
}): canvasTypes.CanvasLayoutEdge {
  const { src, dst, edge, idx, routeState } = input;
  /** 估算后的连线标签徽章像素宽度。 */
  const labelWidth = measureEdgeLabelWidth(edge.label);
  /** 连线唯一渲染键。 */
  const edgeId = `fl-${String(idx)}-${edge.from}->${edge.to}`;

  //==========================================================
  //  1. 向上折返回边与自环边：沿右侧空闲外绕通道绘制弧线，自环上下错开控制点防塌陷
  //==========================================================
  if (input.isBack || src.id === dst.id) {
    const isSelfLoop = src.id === dst.id;
    const startX = src.x + src.width;
    const endX = dst.x + dst.width + 2;
    let startY = Math.round(src.y + src.height / 2);
    let endY = Math.round(dst.y + dst.height / 2);
    let ctrl1Y = startY;
    let ctrl2Y = endY;
    if (isSelfLoop) {
      startY = Math.round(src.y + src.height * 0.28);
      endY = Math.round(dst.y + dst.height * 0.72);
      ctrl1Y = startY - 34;
      ctrl2Y = endY + 34;
    }

    const arcX = Math.round(routeState.baseNodeRight + 42 + routeState.backEdgeSlot * 36);
    routeState.backEdgeSlot += 1;

    const pathD =
      `M ${String(startX)} ${String(startY)} `
      + `C ${String(arcX)} ${String(ctrl1Y)}, ${String(arcX)} ${String(ctrl2Y)}, `
      + `${String(endX)} ${String(endY)}`;
    const mid = evalCubicBezierPoint({
      x0: startX,
      y0: startY,
      x1: arcX,
      y1: ctrl1Y,
      x2: arcX,
      y2: ctrl2Y,
      x3: endX,
      y3: endY,
      t: 0.5,
    });
    const edgeRight = Math.max(arcX, mid.x + Math.ceil(labelWidth / 2));
    if (edgeRight > routeState.maxContentRight) {
      routeState.maxContentRight = edgeRight;
    }
    const loopTop = Math.min(startY - 12, mid.y - 14);
    if (isSelfLoop && loopTop < routeState.minContentTop) {
      routeState.minContentTop = loopTop;
    }
    return {
      id: edgeId,
      pathD,
      startX,
      startY,
      endX,
      endY,
      hasArrow: true,
      isBackEdge: true,
      depth: src.depth,
      label: edge.label,
      labelX: mid.x,
      labelY: mid.y,
      labelWidth,
    };
  }

  //==========================================================
  //  2. 同层横向连线：检测中间节点最大高度，抬高弧线避让穿心并记录顶部留白需求
  //==========================================================
  if (dst.depth === src.depth) {
    let startX = src.x + src.width;
    let endX = dst.x - 2;
    if (dst.x < src.x) {
      startX = src.x;
      endX = dst.x + dst.width + 2;
    }
    const startY = Math.round(src.y + src.height / 2);
    const endY = Math.round(dst.y + dst.height / 2);
    const spanLeft = Math.min(startX, endX);
    const spanRight = Math.max(startX, endX);
    let hasIntermediate = false;
    let minIntermediateTop = Math.min(src.y, dst.y);
    for (const candidate of input.allNodes) {
      if (candidate.id === src.id || candidate.id === dst.id || candidate.depth !== src.depth) {
        continue;
      }
      if (candidate.x < spanRight && candidate.x + candidate.width > spanLeft) {
        hasIntermediate = true;
        if (candidate.y < minIntermediateTop) {
          minIntermediateTop = candidate.y;
        }
      }
    }

    let ctrlY = Math.round(Math.min(startY, endY) - 24);
    if (hasIntermediate) {
      const avgEndY = (startY + endY) / 2;
      const targetApexY = minIntermediateTop - 26 - routeState.sameLayerSkipSlot * 18;
      routeState.sameLayerSkipSlot += 1;
      ctrlY = Math.round((targetApexY - 0.25 * avgEndY) / 0.75);
    }

    const midX = Math.round((startX + endX) / 2);
    const pathD =
      `M ${String(startX)} ${String(startY)} `
      + `C ${String(midX)} ${String(ctrlY)}, ${String(midX)} ${String(ctrlY)}, ${String(endX)} ${String(endY)}`;
    const mid = evalCubicBezierPoint({
      x0: startX,
      y0: startY,
      x1: midX,
      y1: ctrlY,
      x2: midX,
      y2: ctrlY,
      x3: endX,
      y3: endY,
      t: 0.5,
    });
    const curveTop = mid.y - 16;
    if (curveTop < routeState.minContentTop) {
      routeState.minContentTop = curveTop;
    }
    const labelRight = mid.x + Math.ceil(labelWidth / 2);
    if (labelRight > routeState.maxContentRight) {
      routeState.maxContentRight = labelRight;
    }
    return {
      id: edgeId,
      pathD,
      startX,
      startY,
      endX,
      endY,
      hasArrow: true,
      isBackEdge: false,
      depth: src.depth,
      label: edge.label,
      labelX: mid.x,
      labelY: mid.y,
      labelWidth,
    };
  }

  //==========================================================
  //  3. 常规向下连线与跨层遮挡自动外绕
  //==========================================================
  const startX = Math.round(src.x + src.width / 2);
  const startY = src.y + src.height;
  const endX = Math.round(dst.x + dst.width / 2);
  const endY = dst.y - 2;
  let ctrl1X = startX;
  let ctrl2X = endX;
  let ctrl1Y = Math.round(startY + (endY - startY) * 0.48);
  let ctrl2Y = Math.round(startY + (endY - startY) * 0.52);

  if (dst.depth - src.depth > 1) {
    let blocked = false;
    const minLineX = Math.min(startX, endX) - 18;
    const maxLineX = Math.max(startX, endX) + 18;
    for (const candidate of input.allNodes) {
      if (candidate.depth <= src.depth || candidate.depth >= dst.depth) {
        continue;
      }
      if (candidate.x <= maxLineX && candidate.x + candidate.width >= minLineX) {
        blocked = true;
        break;
      }
    }
    if (blocked) {
      const bowX = Math.round(routeState.baseNodeRight + 32 + routeState.skipEdgeSlot * 28);
      routeState.skipEdgeSlot += 1;
      ctrl1X = bowX;
      ctrl2X = bowX;
      ctrl1Y = Math.round(startY + (endY - startY) * 0.28);
      ctrl2Y = Math.round(startY + (endY - startY) * 0.72);
      if (bowX > routeState.maxContentRight) {
        routeState.maxContentRight = bowX;
      }
    }
  }

  const pathD =
    `M ${String(startX)} ${String(startY)} `
    + `C ${String(ctrl1X)} ${String(ctrl1Y)}, ${String(ctrl2X)} ${String(ctrl2Y)}, `
    + `${String(endX)} ${String(endY)}`;
  const mid = evalCubicBezierPoint({
    x0: startX,
    y0: startY,
    x1: ctrl1X,
    y1: ctrl1Y,
    x2: ctrl2X,
    y2: ctrl2Y,
    x3: endX,
    y3: endY,
    t: 0.5,
  });
  const labelRight = mid.x + Math.ceil(labelWidth / 2);
  if (labelRight > routeState.maxContentRight) {
    routeState.maxContentRight = labelRight;
  }

  return {
    id: edgeId,
    pathD,
    startX,
    startY,
    endX,
    endY,
    hasArrow: true,
    isBackEdge: false,
    depth: src.depth,
    label: edge.label,
    labelX: mid.x,
    labelY: mid.y,
    labelWidth,
  };
}
