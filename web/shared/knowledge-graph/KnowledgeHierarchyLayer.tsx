/**
 * 积木 AI 多形态知识画布层级视图渲染层组件（KnowledgeHierarchyLayer）：
 * 1. 支持左→右思维树（tree-lr）与金字塔层级图（pyramid）两种结构化图形渲染；
 * 2. 绘制金字塔半透明梯形层级导引带、平滑 SVG 三次贝塞尔连接线与 248px 精致思维导图卡片；
 * 3. 在每张卡片顶部展示层级/分类微标与掌握度徽章（✓ 已掌握·过一眼即可 / ★ 重点精读），底部展示子项数与前 2 个 #标签。
 * 挂载方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';
import * as masteryWidgets from './KnowledgeMasteryWidgets.tsx';

/** 层级视图渲染层组件属性契约。 */
export interface KnowledgeHierarchyLayerProps {
  readonly layout: hierarchyLayout.KnowledgeHierarchyLayoutResult;  /** 计算完成的层级卡片、连线与导引带 */
  readonly selectedNodeId: string;                                  /** 当前选中的节点 ID */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void; /** 单击卡片打开详情抽屉回调 */
}

/**
 * 渲染左→右思维树或金字塔结构化 SVG 连线、梯形导引带与思维卡片层。
 * 挂载方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 * @param props 布局结果、当前选中 ID 与点击选择回调。
 * @returns 层级画布世界层 JSX 元素。
 */
export function KnowledgeHierarchyLayer(props: KnowledgeHierarchyLayerProps): react.JSX.Element {
  const { layout, selectedNodeId } = props;
  const hasSelection = selectedNodeId.length > 0;

  return (
    <>
      <svg className="jb-kb-edges" width="1" height="1" aria-hidden="true">
        {layout.mode === 'pyramid' && layout.bands.map((band) => (
          <g key={`band-${String(band.depth)}`} className="jb-kb-pyramid-band" data-depth={band.depth}>
            <polygon points={band.points} className="jb-kb-pyramid-band__poly" />
            <text
              x={0}
              y={band.topY + 24}
              textAnchor="middle"
              className="jb-kb-pyramid-band__label"
            >
              {band.label} · {String(band.count)} 项
            </text>
          </g>
        ))}

        {layout.edges.map((edge) => {
          const touchesSel = hasSelection && (edge.source === selectedNodeId || edge.target === selectedNodeId);
          let edgeCls = 'jb-kb-hedge';
          if (touchesSel) { edgeCls += ' is-highlighted'; }
          if (hasSelection && !touchesSel) { edgeCls += ' is-dimmed'; }
          return <path key={edge.id} d={edge.pathD} className={edgeCls} fill="none" />;
        })}
      </svg>

      {layout.cards.map((card) => {
        const isSelected = card.id === selectedNodeId;
        const previewTags = card.tags.slice(0, 2);
        const hasExcerpt = card.excerpt.length > 0;
        let cardCls = `jb-kb-hcard jb-kb-hcard--${card.nodeType}`;
        if (isSelected) { cardCls += ' is-selected'; }

        return (
          <button
            key={card.id}
            type="button"
            className={cardCls}
            data-mastery={card.mastery}
            data-selected={isSelected}
            aria-label={card.title}
            style={{
              left: `${String(card.x)}px`,
              top: `${String(card.y)}px`,
              width: `${String(card.width)}px`,
              height: `${String(card.height)}px`,
            }}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              props.onSelectNode({ nodeId: card.id });
            }}
          >
            <div className="jb-kb-hcard__head">
              <span className="jb-kb-hcard__cat">
                <span className={`jb-know-dot jb-know-dot--${card.nodeType}`} aria-hidden="true" />
                <span className="jb-kb-hcard__level">L{String(card.depth + 1)}</span>
              </span>

              <div className="jb-kb-hcard__badges">
                <masteryWidgets.KnowledgeMasteryBadge mastery={card.mastery} compact />
              </div>
            </div>

            <div className="jb-kb-hcard__title" title={card.title}>
              {card.title}
            </div>

            {hasExcerpt && <div className="jb-kb-hcard__excerpt">{card.excerpt}</div>}
            {!hasExcerpt && (
              <div className="jb-kb-hcard__excerpt is-empty">暂无正文内容，点击查看或编辑…</div>
            )}

            <div className="jb-kb-hcard__foot">
              {card.childCount > 0 && (
                <span className="jb-kb-hcard__children">
                  <antdIcons.FolderOutlined />
                  <span>子项 {String(card.childCount)}</span>
                </span>
              )}

              <div className="jb-kb-hcard__tags">
                {previewTags.map((tag) => (
                  <span key={tag} className="jb-kb-hcard__tag">#{tag}</span>
                ))}
                {card.tags.length > 2 && (
                  <span className="jb-kb-hcard__tag-more">+{String(card.tags.length - 2)}</span>
                )}
              </div>
            </div>
          </button>
        );
      })}
    </>
  );
}
