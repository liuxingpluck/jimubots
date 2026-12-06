/**
 * 积木 AI 会话地图 SVG 连线图层与空态引导视图组件（归位 web/shared/session-map/）：
 * 1. 渲染主干纵向演进虚线、前台→后台 work 派生线（暖琥珀）与手动分叉线（青色）；
 * 2. 支持自定义空态标题、说明与快捷操作按钮（机器人地图与工作区地图零重复共用）；
 * 3. 挂载方：web/shared/session-map/SessionMapCanvas.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';

/** SVG 连线图层组件属性。 */
export interface MapEdgesSvgProps {
  /** 计算后的贝塞尔连线路径数组。 */
  readonly edgeCurves: readonly mapTypes.MapEdgeCurve[];
}

/**
 * 渲染全部会话主干演进虚线、work 后台派生线与手动分叉连线 SVG 图层。
 * 挂载方：web/shared/session-map/SessionMapCanvas.tsx。
 * @param props 连线路径集合。
 * @returns SVG 连线图层 JSX 元素。
 */
export function MapEdgesSvg(props: MapEdgesSvgProps): react.JSX.Element {

  //==========================================================
  //  1. 映射全部连线语义样式与箭头标记引用
  //==========================================================
  const edgePaths = props.edgeCurves.map((curve) => {
    let edgeCls = 'jb-smap-edge jb-smap-edge--seq';
    if (curve.edgeVariant === 'work') {
      edgeCls = 'jb-smap-edge jb-smap-edge--work';
    }
    if (curve.edgeVariant === 'fork') {
      edgeCls = 'jb-smap-edge jb-smap-edge--fork';
    }
    if (curve.edgeVariant === 'knowledge') {
      edgeCls = 'jb-smap-edge jb-smap-edge--knowledge';
    }
    if (curve.edgeVariant === 'crosslink') {
      edgeCls = 'jb-smap-edge jb-smap-edge--crosslink';
    }
    if (curve.isHighlighted) {
      edgeCls += ' is-highlighted';
    }
    let markerEnd;
    if (curve.isFork && curve.isHighlighted) {
      markerEnd = 'url(#jb-smap-arrow-hl)';
    }
    if (curve.isFork && !curve.isHighlighted && curve.edgeVariant === 'work') {
      markerEnd = 'url(#jb-smap-arrow-work)';
    }
    if (curve.isFork && !curve.isHighlighted && curve.edgeVariant === 'fork') {
      markerEnd = 'url(#jb-smap-arrow)';
    }
    if (curve.isFork && !curve.isHighlighted && curve.edgeVariant === 'knowledge') {
      markerEnd = 'url(#jb-smap-arrow-knowledge)';
    }
    return <path key={curve.edge.id} d={curve.pathD} className={edgeCls} markerEnd={markerEnd} />;
  });

  //==========================================================
  //  2. 输出 SVG 箭头定义与连线矢量图层
  //==========================================================
  return (
    <svg className="jb-smap-edges" aria-hidden="true">
      <defs>
        <marker
          id="jb-smap-arrow"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" className="jb-smap-arrow-head" />
        </marker>
        <marker
          id="jb-smap-arrow-work"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" className="jb-smap-arrow-head jb-smap-arrow-head--work" />
        </marker>
        <marker
          id="jb-smap-arrow-knowledge"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" className="jb-smap-arrow-head jb-smap-arrow-head--knowledge" />
        </marker>
        <marker
          id="jb-smap-arrow-hl"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" className="jb-smap-arrow-head is-highlighted" />
        </marker>
      </defs>
      {edgePaths}
    </svg>
  );
}

/** 地图空态或筛选零结果提示组件属性。 */
export interface MapEmptyOverlayProps {
  /** 图谱总节点数。 */
  readonly totalCount: number;
  /** 当前过滤后可见节点数。 */
  readonly filteredCount: number;
  /** 是否正在加载图谱。 */
  readonly loadingMap: boolean;
  /** 可选自定义无节点空态主标题。 */
  readonly emptyTitle?: string;
  /** 可选自定义无节点空态辅助描述。 */
  readonly emptyDescription?: string;
  /** 可选无节点空态快捷操作元素（如工作区「新建根会话」按钮）。 */
  readonly emptyAction?: react.ReactNode;
  /** 清除筛选回调。 */
  readonly onClearFilter: () => void;
}

/**
 * 渲染无会话节点或过滤结果为空时的画布空态引导浮层。
 * 挂载方：web/shared/session-map/SessionMapCanvas.tsx。
 * @param props 空态判断状态、可选定制文案与清除筛选回调。
 * @returns 空态浮层 JSX 元素或空。
 */
export function MapEmptyOverlay(props: MapEmptyOverlayProps): react.JSX.Element | null {
  if (props.totalCount === 0 && !props.loadingMap) {
    let titleText = '当前尚无会话节点';
    if (props.emptyTitle !== undefined && props.emptyTitle.trim().length > 0) {
      titleText = props.emptyTitle.trim();
    }
    let descText = '发送消息后即可在画布上实时生成前台主干与后台分支树形会话图谱。';
    if (props.emptyDescription !== undefined && props.emptyDescription.trim().length > 0) {
      descText = props.emptyDescription.trim();
    }
    return (
      <div className="jb-smap-empty">
        <antdIcons.DeploymentUnitOutlined className="jb-smap-empty__icon" />
        <strong>{titleText}</strong>
        <p>{descText}</p>
        {props.emptyAction}
      </div>
    );
  }
  if (props.totalCount > 0 && props.filteredCount === 0) {
    return (
      <div className="jb-smap-empty">
        <strong>没有匹配当前筛选条件的会话</strong>
        <p>可切换状态筛选或清空关键词以查看全部 {String(props.totalCount)} 个节点。</p>
        <antd.Button size="small" onClick={props.onClearFilter}>
          清除筛选
        </antd.Button>
      </div>
    );
  }
  return null;
}
