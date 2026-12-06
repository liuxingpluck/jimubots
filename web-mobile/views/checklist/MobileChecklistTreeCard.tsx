/**
 * 积木 AI 独立手机端「工作清单」单行树形任务卡片组件：
 * 1. 支持树形层级垂直/拐角连接线、父项折叠/展开按钮（▸/▾）、子任务进度胶囊（2/5）与「+ 子任务」入口；
 * 2. 点击「+ 子任务」就地展开单行极速新增栏，提交立即创建 `parentId: item.id` 子任务；
 * 3. 严格保持卡片与外层树行 `flex: 0 0 auto` 防止列表压缩扁塌；
 * 4. 挂载方：web-mobile/views/checklist/MobileChecklistView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as helpers from './ChecklistHelpers.ts';
import type * as treeHelper from './ChecklistTreeHelper.ts';

/** 手机端树形任务卡片组件属性契约。 */
export interface MobileChecklistTreeCardProps {
  /** 当前行树形渲染元数据。 */
  readonly row: treeHelper.ChecklistTreeRow;
  /** 当前是否正在切换本任务的完成勾选状态。 */
  readonly toggling: boolean;
  /** 当前行是否展开就地「+ 子任务」输入框。 */
  readonly quickSubtaskOpen: boolean;
  /** 就地子任务输入草稿文本。 */
  readonly quickSubtaskDraft: string;
  /** 是否正在提交创建子任务。 */
  readonly creatingSubtask: boolean;
  /** 点击卡片进入任务详情页回调。 */
  readonly onSelectItem: (itemId: string) => void;
  /** 点击左侧圆圈切换任务完成状态回调。 */
  readonly onToggleDone: (ev: react.MouseEvent<HTMLButtonElement>, item: checklistTypes.ChecklistItem) => void;
  /** 点击父项折叠/展开按钮回调。 */
  readonly onToggleCollapse: (itemId: string) => void;
  /** 点击「+ 子任务」切换就地新增栏回调。 */
  readonly onOpenQuickSubtask: (itemId: string) => void;
  /** 更新就地子任务输入文本回调。 */
  readonly onChangeQuickSubtaskDraft: (value: string) => void;
  /** 提交就地新建子任务回调。 */
  readonly onSubmitQuickSubtask: (parentId: string) => void;
  /** 取消就地新建子任务回调。 */
  readonly onCancelQuickSubtask: () => void;
}

/**
 * 渲染手机端工作清单单行树形任务卡片（含连接线、折叠控制、进度胶囊与就地子任务极速创建）。
 * 挂载方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param props 树行数据、状态与交互回调集合。
 * @returns 树形任务卡片行 JSX 元素。
 */
export function MobileChecklistTreeCard(props: MobileChecklistTreeCardProps): react.JSX.Element {
  const { row } = props;
  const { item } = row;

  const previewText = helpers.extractMarkdownPreview({ markdownText: item.content });
  const timeText = formatUtils.formatRelativeTimeLabel({ timestamp: item.updatedAt });

  let toggleAriaLabel = '标记为已完成';
  if (item.done) {
    toggleAriaLabel = '重新标为未完成';
  }

  let foldAriaLabel = '折叠子任务';
  let foldIcon = <antdIcons.CaretDownOutlined />;
  if (row.isCollapsed) {
    foldAriaLabel = '展开子任务';
    foldIcon = <antdIcons.CaretRightOutlined />;
  }

  let cardClass = 'jb-m-chk-card';
  if (row.isContextOnly) {
    cardClass += ' is-context-only';
  }

  let progressClass = 'jb-m-chk-progress';
  if (row.subtaskTotal > 0 && row.subtaskDone >= row.subtaskTotal) {
    progressClass += ' is-all-done';
  }

  let depthLabel = '';
  if (row.depth > 3) {
    depthLabel = `L${String(row.depth + 1)}`;
  }

  return (
    <div className="jb-m-chk-tree-node" data-depth={row.depth}>
      <div className="jb-m-chk-tree-row" role="listitem">
        {row.depth > 0 && (
          <div className="jb-m-chk-tree-guides" aria-hidden="true">
            {row.guideContinues.map((cont, gIdx) => {
              let slotClass = 'jb-m-chk-guide-slot';
              if (cont) {
                slotClass += ' is-line';
              }
              return <span key={`${item.id}-g-${String(gIdx)}`} className={slotClass} />;
            })}
            <span className="jb-m-chk-guide-elbow" data-last={row.isLastChild} />
          </div>
        )}

        <article
          className={cardClass}
          data-done={item.done}
          onClick={() => props.onSelectItem(item.id)}
        >
          <button
            type="button"
            className="jb-m-chk-card__check"
            aria-label={toggleAriaLabel}
            aria-pressed={item.done}
            disabled={props.toggling}
            onClick={(ev) => props.onToggleDone(ev, item)}
          >
            <span className="jb-m-chk-card__check-circle">
              {item.done && <antdIcons.CheckOutlined />}
            </span>
          </button>

          <div className="jb-m-chk-card__content">
            <div className="jb-m-chk-card__title-row">
              {row.hasChildren && (
                <button
                  type="button"
                  className="jb-m-chk-fold-btn"
                  aria-label={foldAriaLabel}
                  aria-expanded={!row.isCollapsed}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    props.onToggleCollapse(item.id);
                  }}
                >
                  {foldIcon}
                </button>
              )}

              <div className="jb-m-chk-card__title">{item.title}</div>

              {row.subtaskTotal > 0 && (
                <span className={progressClass} title="已完成子任务 / 子任务总数">
                  {String(row.subtaskDone)}/{String(row.subtaskTotal)}
                </span>
              )}
            </div>

            {previewText.length > 0 && (
              <div className="jb-m-chk-card__preview">{previewText}</div>
            )}

            <div className="jb-m-chk-card__foot">
              {depthLabel.length > 0 && <span className="jb-mono-chip">{depthLabel}</span>}
              {item.tags.map((tag) => (
                <span key={tag} className="jb-m-chk-card__tag">
                  #{tag}
                </span>
              ))}
              {item.blocks.length > 0 && (
                <span className="jb-mono-chip">记录 {String(item.blocks.length)}</span>
              )}
              <button
                type="button"
                className="jb-m-chk-sub-add-btn"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onOpenQuickSubtask(item.id);
                }}
              >
                <antdIcons.PlusOutlined />
                <span>子任务</span>
              </button>
              {timeText.length > 0 && (
                <span className="jb-m-chk-card__time">{timeText}</span>
              )}
            </div>
          </div>
        </article>
      </div>

      {props.quickSubtaskOpen && (
        <div
          className="jb-m-chk-inline-sub"
          onClick={(ev) => ev.stopPropagation()}
        >
          <antd.Input
            size="small"
            autoFocus
            disabled={props.creatingSubtask}
            value={props.quickSubtaskDraft}
            placeholder={`为「${item.title}」添加子任务…`}
            onChange={(ev) => props.onChangeQuickSubtaskDraft(ev.target.value)}
            onPressEnter={() => props.onSubmitQuickSubtask(item.id)}
          />
          <antd.Button
            size="small"
            type="primary"
            loading={props.creatingSubtask}
            disabled={props.quickSubtaskDraft.trim().length === 0}
            onClick={() => props.onSubmitQuickSubtask(item.id)}
          >
            添加
          </antd.Button>
          <antd.Button
            size="small"
            disabled={props.creatingSubtask}
            onClick={props.onCancelQuickSubtask}
          >
            取消
          </antd.Button>
        </div>
      )}
    </div>
  );
}
