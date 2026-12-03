/**
 * 积木 AI 会话地图 SVG 连线图层与空态引导视图组件：
 * 渲染主干纵向演进虚线、前台→后台 work 派生线（暖琥珀）与手动分叉线（青色），并在无节点时显示清晰引导。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from './MapTypes.ts';

/** SVG 连线图层组件属性。 */
export interface MapEdgesSvgProps {
  readonly edgeCurves: readonly mapTypes.MapEdgeCurve[]; /** 计算后的贝塞尔连线路径数组 */
}

/**
 * 渲染全部会话主干演进虚线、work 后台派生线与手动分叉连线 SVG 图层。
 * @param props 连线路径集合。
 * @returns SVG 连线图层 JSX 元素。
 */
export function MapEdgesSvg(props: MapEdgesSvgProps): react.JSX.Element {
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
      {props.edgeCurves.map((curve) => {
        let edgeCls = 'jb-smap-edge jb-smap-edge--seq';
        if (curve.edgeVariant === 'work') {
          edgeCls = 'jb-smap-edge jb-smap-edge--work';
        }
        if (curve.edgeVariant === 'fork') {
          edgeCls = 'jb-smap-edge jb-smap-edge--fork';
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
        return <path key={curve.edge.id} d={curve.pathD} className={edgeCls} markerEnd={markerEnd} />;
      })}
    </svg>
  );
}

/** 地图空态或筛选零结果提示组件属性。 */
export interface MapEmptyOverlayProps {
  readonly totalCount: number;        /** 总节点数 */
  readonly filteredCount: number;     /** 当前过滤后可见节点数 */
  readonly loadingMap: boolean;       /** 是否正在加载图谱 */
  readonly onClearFilter: () => void; /** 清除筛选回调 */
}

/**
 * 渲染无会话节点或过滤结果为空时的画布空态引导浮层。
 * @param props 空态判断状态与清除筛选回调。
 * @returns 空态浮层 JSX 元素或空。
 */
export function MapEmptyOverlay(props: MapEmptyOverlayProps): react.JSX.Element | null {
  if (props.totalCount === 0 && !props.loadingMap) {
    return (
      <div className="jb-smap-empty">
        <antdIcons.DeploymentUnitOutlined className="jb-smap-empty__icon" />
        <strong>当前机器人尚无会话节点</strong>
        <p>直接在下方输入框发送消息，即可在画布上实时生成前台主干与后台分支树形会话图谱。</p>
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
