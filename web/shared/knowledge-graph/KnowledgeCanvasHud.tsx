/**
 * 积木 AI 多形态知识画布顶部悬浮控制栏（HUD）与右下缩放工具条组件（KnowledgeCanvasHud）：
 * 1. 顶栏集成三态结构图形切换器（左→右思维树 / 金字塔 / 星网双链）与掌握度筛选胶囊；
 * 2. 集成虚拟滚动多选 #标签 下拉框、关键词检索、工具节点开关、刷新与 + 新建知识入口；
 * 3. 右下提供清晰缩放预设、居中适配、加减微调与星网拖拽坐标重置按钮。
 * 挂载方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as viewportHelper from './KnowledgeDotViewportHelper.ts';
import type * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';
import * as masteryWidgets from './KnowledgeMasteryWidgets.tsx';

interface LayoutModeOption {
  readonly value: hierarchyLayout.KnowledgeCanvasLayoutMode;
  readonly label: string;
  readonly icon: react.JSX.Element;
}

const LAYOUT_MODE_OPTIONS: readonly LayoutModeOption[] = [
  { value: 'tree-lr', label: '左→右思维树', icon: <antdIcons.PartitionOutlined /> },
  { value: 'pyramid', label: '金字塔', icon: <antdIcons.ApartmentOutlined /> },
  { value: 'star', label: '星网双链', icon: <antdIcons.DeploymentUnitOutlined /> },
];

/** 画布顶部悬浮工具栏组件属性契约。 */
export interface KnowledgeCanvasHudProps {
  readonly layoutMode: hierarchyLayout.KnowledgeCanvasLayoutMode;       /** 当前图形布局模式 */
  readonly masteryFilter: hierarchyLayout.KnowledgeMasteryFilter;       /** 当前掌握度筛选 */
  readonly masteryCounts: {                                             /** 各掌握度节点计数 */
    readonly all: number;
    readonly focus: number;
    readonly mastered: number;
  };
  readonly visibleCount: number;                                        /** 当前可见节点数 */
  readonly totalCount: number;                                          /** 当前作用域总节点数 */
  readonly tagOptions: readonly { readonly value: string; readonly label: string }[]; /** 标签统计选项 */
  readonly selectedTags: readonly string[];                             /** 已选过滤标签 */
  readonly keyword: string;                                             /** 当前搜索关键词 */
  readonly showTools: boolean;                                          /** 是否显示工具节点 */
  readonly loading: boolean;                                            /** 是否正在刷新加载 */
  readonly onChangeLayoutMode: (input: {                                /** 切换画布结构图形回调 */
    readonly mode: hierarchyLayout.KnowledgeCanvasLayoutMode;
  }) => void;
  readonly onChangeMasteryFilter: (input: {                             /** 切换掌握度筛选回调 */
    readonly filter: hierarchyLayout.KnowledgeMasteryFilter;
  }) => void;
  readonly onChangeTags: (input: { readonly tags: readonly string[] }) => void; /** 标签筛选回调 */
  readonly onChangeKeyword: (input: { readonly keyword: string }) => void;      /** 检索词变更回调 */
  readonly onToggleShowTools: (checked: boolean) => void;                       /** 工具开关回调 */
  readonly onRefresh: () => void;                                               /** 刷新数据回调 */
  readonly onRequestCreate: () => void;                                         /** 新建知识回调 */
}

/**
 * 渲染知识画布顶部悬浮控制条（图形切换器 + 掌握度筛选 + 标签检索 + 操作按钮）。
 * @param props 布局模式、筛选态、统计计数与交互回调。
 * @returns 顶栏 HUD JSX 元素。
 */
export function KnowledgeCanvasHud(props: KnowledgeCanvasHudProps): react.JSX.Element {
  return (
    <div className="jb-kb-hud" onPointerDown={(ev) => ev.stopPropagation()}>
      <div className="jb-kb-hud__primary">
        <div className="jb-kb-layout-switch" role="group" aria-label="切换知识画布结构图形">
          {LAYOUT_MODE_OPTIONS.map((opt) => {
            const active = props.layoutMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                className="jb-kb-layout-switch__btn"
                data-active={active}
                aria-pressed={active}
                onClick={() => props.onChangeLayoutMode({ mode: opt.value })}
              >
                {opt.icon}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>

        <masteryWidgets.KnowledgeMasteryFilterPills
          value={props.masteryFilter}
          counts={props.masteryCounts}
          compact
          onChange={props.onChangeMasteryFilter}
        />

        <span className="jb-kb-hud__stats">
          可见 {String(props.visibleCount)} / 共 {String(props.totalCount)}
        </span>
      </div>

      <div className="jb-kb-hud__controls">
        <antd.Select<string[]>
          mode="multiple"
          size="small"
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          virtual
          maxTagCount="responsive"
          popupMatchSelectWidth={false}
          className="jb-kb-hud__tag-select"
          placeholder={`筛选标签 (全部 ${String(props.tagOptions.length)})`}
          aria-label="按标签筛选思考网节点"
          value={[...props.selectedTags]}
          options={[...props.tagOptions]}
          onChange={(vals) => props.onChangeTags({ tags: vals })}
        />
        <antd.Input
          size="small"
          allowClear
          className="jb-kb-hud__search"
          prefix={<antdIcons.SearchOutlined />}
          placeholder="搜知识/标签/工具…"
          value={props.keyword}
          onChange={(ev) => props.onChangeKeyword({ keyword: ev.target.value })}
        />
        <label className="jb-kb-hud__switch">
          <antd.Switch size="small" checked={props.showTools} onChange={props.onToggleShowTools} />
          <span>工具节点</span>
        </label>
        <antd.Button
          size="small"
          icon={<antdIcons.ReloadOutlined />}
          loading={props.loading}
          onClick={props.onRefresh}
        />
        <antd.Button
          size="small"
          type="primary"
          icon={<antdIcons.PlusOutlined />}
          onClick={props.onRequestCreate}
        >
          新建知识
        </antd.Button>
      </div>
    </div>
  );
}

/** 画布右下角缩放与适配工具条组件属性契约。 */
export interface KnowledgeCanvasZoomBarProps {
  readonly scale: number;                                          /** 当前视口缩放倍率 */
  readonly layoutMode: hierarchyLayout.KnowledgeCanvasLayoutMode;  /** 当前结构图形模式 */
  readonly onApplyScale: (targetScale: number) => void;            /** 设置指定缩放倍率回调 */
  readonly onFitView: () => void;                                  /** 一键居中适配全图回调 */
  readonly onResetStarPositions: () => void;                       /** 重置星网手工拖拽坐标回调 */
}

/**
 * 渲染画布右下角缩放控制、居中适配与星网坐标重置悬浮条。
 * @param props 缩放倍率、布局模式与控制回调。
 * @returns 缩放控制条 JSX 元素。
 */
export function KnowledgeCanvasZoomBar(props: KnowledgeCanvasZoomBarProps): react.JSX.Element {
  return (
    <div className="jb-kb-zoom-bar" onPointerDown={(ev) => ev.stopPropagation()}>
      <antd.Button size="small" onClick={() => props.onApplyScale(viewportHelper.PRESET_CLEAR_SCALE)}>
        60% 清晰
      </antd.Button>
      <antd.Button size="small" icon={<antdIcons.AimOutlined />} onClick={props.onFitView}>
        居中适配
      </antd.Button>
      <antd.Button
        size="small"
        icon={<antdIcons.MinusOutlined />}
        onClick={() => props.onApplyScale(props.scale * 0.84)}
      />
      <span className="jb-kb-zoom-bar__val">{String(Math.round(props.scale * 100))}%</span>
      <antd.Button
        size="small"
        icon={<antdIcons.PlusOutlined />}
        onClick={() => props.onApplyScale(props.scale * 1.18)}
      />
      {props.layoutMode === 'star' && (
        <antd.Tooltip title="重置本机器人手动拖拽坐标">
          <antd.Button
            size="small"
            icon={<antdIcons.CompressOutlined />}
            onClick={props.onResetStarPositions}
          />
        </antd.Tooltip>
      )}
    </div>
  );
}
