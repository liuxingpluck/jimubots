/**
 * 积木 AI 会话地图 HUD 浮层控制组件（归位 web/shared/session-map/）：
 * 1. 包含左上角状态筛选与搜索框、左下角实时并发计数徽章、右下角缩放/居中适配/重置排版控制条；
 * 2. 挂载方：web/shared/session-map/SessionMapCanvas.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';

/** 地图悬浮控制栏组件属性。 */
export interface MapHudControlsProps {
  /** 当前状态筛选值。 */
  readonly stateFilter: mapTypes.MapStateFilter;
  /** 当前搜索关键词。 */
  readonly searchKeyword: string;
  /** 是否正在拉取图谱。 */
  readonly loadingMap: boolean;
  /** 节点总数量。 */
  readonly nodeCount: number;
  /** 并发波次总数。 */
  readonly waveCount: number;
  /** 当前运行中会话数。 */
  readonly runningCount: number;
  /** 是否处于概览 LOD 模式。 */
  readonly isOverview: boolean;
  /** 当前缩放倍率。 */
  readonly scale: number;
  /** 错误提示信息。 */
  readonly mapError: string;
  /** 切换筛选回调。 */
  readonly onChangeFilter: (input: {
    /** 目标状态筛选值。 */
    readonly filter: mapTypes.MapStateFilter;
  }) => void;
  /** 修改关键词回调。 */
  readonly onChangeKeyword: (input: {
    /** 最新搜索关键词。 */
    readonly keyword: string;
  }) => void;
  /** 手动刷新回调。 */
  readonly onRefresh: () => void;
  /** 按倍率步进缩放回调。 */
  readonly onZoomStep: (input: {
    /** 相对当前倍率的缩放系数。 */
    readonly factor: number;
  }) => void;
  /** 一键居中适配回调。 */
  readonly onFitView: () => void;
  /** 重置自动排版回调。 */
  readonly onResetLayout: () => void;
}

/**
 * 渲染会话地图画布四周的 HUD 筛选栏、实时状态徽章与缩放控制条。
 * 挂载方：web/shared/session-map/SessionMapCanvas.tsx。
 * @param props HUD 控制栏属性。
 * @returns HUD 控制栏 JSX 片段。
 */
export function MapHudControls(props: MapHudControlsProps): react.JSX.Element {

  //==========================================================
  //  1. 组装左上角状态分段筛选器、关键字搜索框与刷新按钮
  //==========================================================
  const filterToolbar = (
    <div className="jb-smap-hud" onPointerDown={(ev) => ev.stopPropagation()}>
      <antd.Segmented
        size="small"
        value={props.stateFilter}
        options={[
          { label: '全部', value: 'all' },
          { label: '运行中', value: 'running' },
          { label: '已完成', value: 'done' },
          { label: '已停止', value: 'stopped' },
          { label: '失败', value: 'failed' },
        ]}
        onChange={(val) => {
          if (val === 'all' || val === 'running' || val === 'done' || val === 'stopped' || val === 'failed') {
            props.onChangeFilter({ filter: val });
          }
        }}
      />
      <antd.Input
        size="small"
        allowClear
        className="jb-smap-hud__search"
        prefix={<antdIcons.SearchOutlined />}
        placeholder="搜索 ID / 提问 / 回复 / Bot…"
        value={props.searchKeyword}
        onChange={(ev) => props.onChangeKeyword({ keyword: ev.target.value })}
      />
      <antd.Tooltip title="立即刷新地图图谱">
        <antd.Button
          size="small"
          icon={<antdIcons.ReloadOutlined />}
          loading={props.loadingMap}
          onClick={props.onRefresh}
        />
      </antd.Tooltip>
    </div>
  );

  //==========================================================
  //  2. 组装左下角实时节点波次图例与并发状态指示条
  //==========================================================
  const liveStatusBadge = (
    <div className="jb-smap-live-badge" onPointerDown={(ev) => ev.stopPropagation()}>
      <span>节点 {String(props.nodeCount)}</span>
      <span>·</span>
      <span>波次 {String(props.waveCount)}</span>
      <span>·</span>
      <span className="jb-smap-legend">
        <span className="jb-smap-legend__dot jb-smap-legend__dot--front" aria-hidden="true" />
        <span>前台主干</span>
      </span>
      <span className="jb-smap-legend">
        <span className="jb-smap-legend__dot jb-smap-legend__dot--work" aria-hidden="true" />
        <span>后台分支</span>
      </span>
      <span className="jb-smap-legend">
        <span className="jb-smap-legend__dot jb-smap-legend__dot--fork" aria-hidden="true" />
        <span>手动分叉</span>
      </span>
      {props.runningCount > 0 && (
        <>
          <span>·</span>
          <span className="jb-smap-live-badge__run">
            <span className="jb-smap-badge__pulse" aria-hidden="true" />
            <span>并发 {String(props.runningCount)} 路</span>
          </span>
        </>
      )}
      {props.isOverview && (
        <>
          <span>·</span>
          <span className="jb-smap-live-badge__lod">概览 LOD</span>
        </>
      )}
      {props.mapError.length > 0 && <span className="jb-smap-live-badge__err">{props.mapError}</span>}
    </div>
  );

  //==========================================================
  //  3. 组装右下角缩放倍率调整与居中适配控制条
  //==========================================================
  const zoomControlBar = (
    <div className="jb-smap-zoom-bar" onPointerDown={(ev) => ev.stopPropagation()}>
      <antd.Tooltip title="缩小画布">
        <antd.Button
          size="small"
          type="text"
          icon={<antdIcons.MinusOutlined />}
          onClick={() => props.onZoomStep({ factor: 0.85 })}
        />
      </antd.Tooltip>
      <span className="jb-smap-zoom-bar__val">{String(Math.round(props.scale * 100))}%</span>
      <antd.Tooltip title="放大画布">
        <antd.Button
          size="small"
          type="text"
          icon={<antdIcons.PlusOutlined />}
          onClick={() => props.onZoomStep({ factor: 1.18 })}
        />
      </antd.Tooltip>
      <antd.Tooltip title="一键居中适配全部节点">
        <antd.Button size="small" type="text" icon={<antdIcons.AimOutlined />} onClick={props.onFitView} />
      </antd.Tooltip>
      <antd.Tooltip title="重置前后台树形排版">
        <antd.Button
          size="small"
          type="text"
          icon={<antdIcons.ApartmentOutlined />}
          onClick={props.onResetLayout}
        />
      </antd.Tooltip>
    </div>
  );

  return (
    <>
      {filterToolbar}
      {liveStatusBadge}
      {zoomControlBar}
    </>
  );
}
