/**
 * 积木 AI 知识库「掌握度徽章」与「一键掌握度筛选胶囊组」公共展示组件（归位 web/shared/knowledge-graph/）：
 * 1. KnowledgeMasteryBadge：统一渲染「✓ 已掌握·过一眼即可」（柔和绿）与「★ 重点精读」（琥珀金星）；
 * 2. KnowledgeMasteryFilterPills：统一渲染「全部 / ★ 仅看需精读增量 / ✓ 已掌握略读」三态筛选胶囊。
 * 挂载方：KnowledgeBoard.tsx、KnowledgeSubitemsSection.tsx、KnowledgeEditorPane.tsx、
 *        KnowledgeHierarchyLayer.tsx、KnowledgeCanvasHud.tsx、KnowledgeDotCanvas.tsx。
 */
import * as react from 'react';
import * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';

/** 掌握度徽章组件属性契约。 */
export interface KnowledgeMasteryBadgeProps {
  readonly tags?: readonly string[];                              /** 可选节点标签数组（用于自动推导掌握度） */
  readonly mastery?: hierarchyLayout.KnowledgeMasteryLevel;        /** 可选直接传入的掌握度结果 */
  readonly compact?: boolean;                                      /** 是否启用紧凑尺寸（用于窄卡片/树节点） */
}

/**
 * 渲染知识条目掌握度徽章（「✓ 已掌握·过一眼即可」或「★ 重点精读」，normal 态不渲染）。
 * @param props 节点标签或已计算掌握度与紧凑标志。
 * @returns 掌握度徽章 JSX 元素或 null。
 */
export function KnowledgeMasteryBadge(props: KnowledgeMasteryBadgeProps): react.JSX.Element | null {
  let level: hierarchyLayout.KnowledgeMasteryLevel = 'normal';
  if (props.mastery !== undefined) {
    level = props.mastery;
  }
  if (props.mastery === undefined && props.tags !== undefined) {
    level = hierarchyLayout.resolveKnowledgeMastery({ tags: props.tags });
  }
  if (level === 'normal') return null;

  const isCompact = props.compact === true;
  if (level === 'mastered') {
    return (
      <span
        className="jb-know-mastery-badge jb-know-mastery-badge--mastered"
        data-compact={isCompact}
        title="已掌握内容，过一眼即可"
      >
        ✓ 已掌握·过一眼即可
      </span>
    );
  }

  return (
    <span
      className="jb-know-mastery-badge jb-know-mastery-badge--focus"
      data-compact={isCompact}
      title="需重点精读的核心增量知识"
    >
      ★ 重点精读
    </span>
  );
}

/** 掌握度筛选胶囊组属性契约。 */
export interface KnowledgeMasteryFilterPillsProps {
  readonly value: hierarchyLayout.KnowledgeMasteryFilter;          /** 当前激活筛选态 */
  readonly counts?: {                                              /** 可选各筛选项对应数量统计 */
    readonly all: number;
    readonly focus: number;
    readonly mastered: number;
  };
  readonly compact?: boolean;                                      /** 是否启用紧凑尺寸（画布顶栏用） */
  readonly onChange: (input: {                                    /** 筛选态切换回调 */
    readonly filter: hierarchyLayout.KnowledgeMasteryFilter;
  }) => void;
}

interface MasteryFilterOption {
  readonly value: hierarchyLayout.KnowledgeMasteryFilter;
  readonly label: string;
}

const MASTERY_FILTER_OPTIONS: readonly MasteryFilterOption[] = [
  { value: 'all', label: '全部' },
  { value: 'focus', label: '★ 仅看需精读增量' },
  { value: 'mastered', label: '✓ 已掌握略读' },
];

/** 读取单个掌握度选项的数量徽标（缺失 counts 时返回 undefined）。 */
function getOptionCount(input: {
  readonly counts: KnowledgeMasteryFilterPillsProps['counts'];
  readonly value: hierarchyLayout.KnowledgeMasteryFilter;
}): number | undefined {
  if (input.counts === undefined) return undefined;
  if (input.value === 'focus') return input.counts.focus;
  if (input.value === 'mastered') return input.counts.mastered;

  return input.counts.all;
}

/**
 * 渲染一键掌握度筛选胶囊栏（全部 / ★ 仅看需精读增量 / ✓ 已掌握略读）。
 * @param props 当前筛选态、数量统计、紧凑态与切换回调。
 * @returns 掌握度筛选胶囊栏 JSX 元素。
 */
export function KnowledgeMasteryFilterPills(props: KnowledgeMasteryFilterPillsProps): react.JSX.Element {
  const isCompact = props.compact === true;
  return (
    <div
      className="jb-know-mastery-filter"
      data-compact={isCompact}
      role="group"
      aria-label="按掌握度筛选知识条目"
    >
      {MASTERY_FILTER_OPTIONS.map((opt) => {
        const active = props.value === opt.value;
        const count = getOptionCount({ counts: props.counts, value: opt.value });
        return (
          <button
            key={opt.value}
            type="button"
            className="jb-know-mastery-pill"
            data-kind={opt.value}
            data-active={active}
            aria-pressed={active}
            onClick={() => {
              if (active && opt.value !== 'all') {
                props.onChange({ filter: 'all' });
                return;
              }
              props.onChange({ filter: opt.value });
            }}
          >
            <span>{opt.label}</span>
            {count !== undefined && <span className="jb-know-mastery-pill__count">{String(count)}</span>}
          </button>
        );
      })}
    </div>
  );
}
