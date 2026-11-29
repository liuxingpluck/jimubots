/**
 * 积木清单统一决策拍板中心极简视图组件（DecisionCenter）：
 * - 针对 390px 手机竖屏单手拇指友好交互设计：大按钮（≥52px）、推荐方案高亮标识、3 句摘要、可选补充意见与一键拍板提交；
 * - 支持 `?view=decisions` 与 `?id=<cardId>` 直达定位，待拍板卡片默认置顶并支持过滤查看已拍板历史；
 * - 支持一键跳转回到绑定的 CTList 任务详情查看完整块流。
 */
import * as React from 'react';

/** 统一决策卡片状态类型（待拍板 / 已拍板）。 */
export type ChecklistDecisionStatus = 'pending' | 'resolved';

/** 统一决策卡片单个备选拍板方案。 */
export interface ChecklistDecisionOption {
  readonly key: string;             /** 选项唯一标识键 */
  readonly label: string;           /** 选项按钮展示文案 */
  readonly recommended?: boolean;   /** 是否为推荐方案 */
}

/** 附着于 CTList 任务上的决策载荷结构。 */
export interface ChecklistItemDecision {
  readonly status: ChecklistDecisionStatus;            /** 当前决策状态 */
  readonly summary: string;                            /** 决策背景简述 */
  readonly options: readonly ChecklistDecisionOption[];/** 可供点选的方案列表 */
  readonly requestedBy?: string;                       /** 发起请求拍板的 AI 名称 */
  readonly selectedOption?: string;                    /** 管理员最终点选的方案 key */
  readonly note?: string;                              /** 管理员附加拍板补充意见 */
  readonly resolvedAt?: number;                        /** 拍板毫秒时间戳 */
  readonly resolvedBy?: string;                        /** 拍板管理员名称 */
  readonly createdAt?: number;                         /** 创建毫秒时间戳 */
}

/** `GET /api/decisions` 返回的决策卡片记录。 */
export interface DecisionCardRecord {
  readonly id: string;                       /** 决策卡主键 ID（与 itemId 相同） */
  readonly itemId: string;                   /** 绑定的 CTList 清单项 ID */
  readonly parentId: string | null;          /** 绑定清单项父任务 ID */
  readonly title: string;                    /** 决策卡标题 */
  readonly tags: readonly string[];          /** 关联标签列表 */
  readonly done: boolean;                    /** 关联清单项完成状态 */
  readonly decision: ChecklistItemDecision;  /** 完整决策状态与选项载荷 */
  readonly createdAt: number;                /** 清单项创建毫秒时间戳 */
  readonly updatedAt: number;                /** 清单项最近更新毫秒时间戳 */
}

/** 提交管理员拍板裁决回调入参。 */
export interface SubmitDecisionResolutionInput {
  readonly cardId: string;           /** 目标决策卡 ID */
  readonly selectedOption: string;   /** 选中的方案 key */
  readonly note?: string;            /** 可选补充意见 */
}

/** 提交管理员拍板裁决回调返回值。 */
export interface SubmitDecisionResolutionResult {
  readonly ok: boolean;       /** 是否成功 */
  readonly error?: string;    /** 可选可读错误文案 */
}

/** 统一决策拍板中心组件属性。 */
export interface DecisionCenterProps {
  readonly decisions: readonly DecisionCardRecord[];       /** 已排序决策卡片列表 */
  readonly pendingCount: number;                           /** 待拍板总数 */
  readonly resolvedCount: number;                          /** 已拍板总数 */
  readonly loading: boolean;                               /** 是否加载中 */
  readonly errorText: string;                              /** 列表级错误提示 */
  readonly focusCardId: string | null;                     /** URL 指定的重点定位卡片 ID */
  readonly isBossAdmin: boolean;                           /** 当前用户是否具备站点管理员拍板权限 */
  readonly nowMs: number;                                  /** 当前毫秒时间戳（用于展示等待时长） */
  readonly onResolveDecision: (
    input: SubmitDecisionResolutionInput,
  ) => Promise<SubmitDecisionResolutionResult>;            /** 提交拍板裁决回调 */
  readonly onOpenChecklistItem: (itemId: string) => void;  /** 跳转查看绑定 CTList 任务回调 */
  readonly onRefresh: () => void;                          /** 刷新列表回调 */
  readonly onBackToChecklist: () => void;                  /** 返回工作清单视图回调 */
}

/** 视图状态筛选标签类型。 */
type DecisionFilterTab = 'pending' | 'all' | 'resolved';

/**
 * 格式化决策等待时长文案（小于 1 分钟显示「刚刚」，否则展示「已等 N 分钟 / 小时」）。
 * @param createdAtMs 发起毫秒时间戳。
 * @param nowMs 当前毫秒时间戳。
 * @returns 可读等待时间文案。
 */
function formatWaitingDuration(createdAtMs: number, nowMs: number): string {
  const diffMs = Math.max(0, nowMs - createdAtMs);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return '刚刚发起';
  if (diffMin < 60) return `已等 ${String(diffMin)} 分钟`;

  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `已等 ${String(diffHours)} 小时`;

  const diffDays = Math.floor(diffHours / 24);
  return `已等 ${String(diffDays)} 天`;
}

/**
 * 格式化拍板时间戳为本地 `MM-DD HH:mm`。
 * @param timestampMs 毫秒时间戳。
 * @returns 简洁日期时间文本。
 */
function formatDecisionTimestamp(timestampMs: number): string {
  const dateObj = new Date(timestampMs);
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hours}:${minutes}`;
}

/**
 * 计算单张卡片默认预选的方案 key（优先选用 `recommended: true` 方案，其次第一项）。
 * @param options 可选方案列表。
 * @returns 默认预选方案 key 或空串。
 */
function resolveDefaultOptionKey(options: readonly ChecklistDecisionOption[]): string {
  const recommendedOption = options.find((opt) => opt.recommended === true);
  if (recommendedOption !== undefined) return recommendedOption.key;

  const firstOption = options[0];
  if (firstOption !== undefined) return firstOption.key;

  return '';
}

/**
 * 在决策列表中查找某个方案 key 对应的展示文案。
 * @param options 方案数组。
 * @param optionKey 选中 key。
 * @returns 匹配展示文案，找不到时回退原 key。
 */
function findOptionLabelByKey(options: readonly ChecklistDecisionOption[], optionKey: string): string {
  const matched = options.find((opt) => opt.key === optionKey);
  if (matched !== undefined) return matched.label;

  return optionKey;
}

/** 单张决策卡片视图组件参数。 */
interface DecisionCardItemProps {
  readonly card: DecisionCardRecord;                       /** 决策卡片记录 */
  readonly isFocused: boolean;                             /** 是否为 URL 重点高亮卡片 */
  readonly isBossAdmin: boolean;                           /** 当前用户是否有拍板权限 */
  readonly nowMs: number;                                  /** 当前毫秒时间戳 */
  readonly onResolveDecision: (
    input: SubmitDecisionResolutionInput,
  ) => Promise<SubmitDecisionResolutionResult>;            /** 提交拍板裁决回调 */
  readonly onOpenChecklistItem: (itemId: string) => void;  /** 查看关联任务回调 */
}

/**
 * 单张极简大按钮决策卡片组件：390px 竖屏单手拇指友好排版。
 * @param props 卡片属性。
 * @returns 卡片 JSX 元素。
 */
function DecisionCardItem(props: DecisionCardItemProps): React.JSX.Element {
  const { card, isFocused, isBossAdmin, nowMs, onResolveDecision, onOpenChecklistItem } = props;
  const { decision } = card;
  const isPending = decision.status === 'pending';

  const [selectedKey, setSelectedKey] = React.useState<string>(() => resolveDefaultOptionKey(decision.options));
  const [noteDraft, setNoteDraft] = React.useState<string>('');
  const [submitting, setSubmitting] = React.useState<boolean>(false);
  const [cardError, setCardError] = React.useState<string>('');

  //M 卡片选项刷新或状态切换时，同步默认选中的推荐方案并清理陈旧错误提示。
  React.useEffect(() => {
    setSelectedKey((prevKey) => {
      if (prevKey.length > 0 && decision.options.some((opt) => opt.key === prevKey)) {
        return prevKey;
      }
      return resolveDefaultOptionKey(decision.options);
    });
  }, [decision.options]);

  const recommendedOption = decision.options.find((opt) => opt.recommended === true);
  const waitAnchorMs = decision.createdAt ?? card.updatedAt;

  /** 提交管理员最终点选与补充意见。 */
  const handleSubmit = async (): Promise<void> => {
    if (!isPending || submitting || selectedKey.length === 0) return;

    setSubmitting(true);
    setCardError('');
    try {
      const outcome = await onResolveDecision({
        cardId: card.id,
        selectedOption: selectedKey,
        note: noteDraft.trim(),
      });
      if (!outcome.ok) {
        setCardError(outcome.error ?? '拍板提交失败，请重试');
        return;
      }
      setNoteDraft('');
    } finally {
      setSubmitting(false);
    }
  };

  let cardClassName = 'chk-decision-card';
  if (isPending) {
    cardClassName = `${cardClassName} is-pending`;
  }
  if (!isPending) {
    cardClassName = `${cardClassName} is-resolved`;
  }
  if (isFocused) {
    cardClassName = `${cardClassName} is-focused`;
  }

  let selectedOptionLabel = '';
  if (selectedKey.length > 0) {
    selectedOptionLabel = findOptionLabelByKey(decision.options, selectedKey);
  }

  return (
    <article className={cardClassName} data-decision-id={card.id}>
      <div className="chk-decision-card-top">
        <div className="chk-decision-badges">
          {isPending && (
            <span className="chk-decision-status-pill is-pending">
              ⏳ 待拍板 · {formatWaitingDuration(waitAnchorMs, nowMs)}
            </span>
          )}
          {!isPending && (
            <span className="chk-decision-status-pill is-resolved">
              ✅ 已拍板
            </span>
          )}
          {decision.requestedBy !== undefined && decision.requestedBy.length > 0 && (
            <span className="chk-decision-requester-pill">
              🤖 发起：{decision.requestedBy}
            </span>
          )}
        </div>
        <button
          type="button"
          className="chk-decision-link-item-btn"
          title="回到工作清单查看该任务完整块流"
          onClick={() => onOpenChecklistItem(card.itemId)}
        >
          查看任务 →
        </button>
      </div>

      <h2 className="chk-decision-card-title">{card.title}</h2>
      <p className="chk-decision-card-summary">{decision.summary}</p>

      {recommendedOption !== undefined && (
        <div className="chk-decision-recommend-bar">
          <span className="chk-decision-recommend-tag">推荐方案</span>
          <span className="chk-decision-recommend-label">{recommendedOption.label}</span>
        </div>
      )}

      {isPending && (
        <div className="chk-decision-action-panel">
          <div className="chk-decision-options-grid" role="radiogroup" aria-label="可选拍板方案">
            {decision.options.map((opt) => {
              const isSelected = selectedKey === opt.key;
              let optClassName = 'chk-decision-option-btn';
              if (opt.recommended === true) {
                optClassName = `${optClassName} is-recommended`;
              }
              if (isSelected) {
                optClassName = `${optClassName} is-selected`;
              }
              return (
                <button
                  key={opt.key}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={optClassName}
                  disabled={submitting}
                  onClick={() => {
                    setSelectedKey(opt.key);
                    setCardError('');
                  }}
                >
                  <span className="chk-decision-option-main">
                    <span className="chk-decision-option-radio" aria-hidden="true">
                      {isSelected && '●'}
                      {!isSelected && '○'}
                    </span>
                    <span className="chk-decision-option-text">{opt.label}</span>
                  </span>
                  {opt.recommended === true && (
                    <span className="chk-decision-option-rec-pill">推荐</span>
                  )}
                </button>
              );
            })}
          </div>

          <input
            type="text"
            className="chk-decision-note-input"
            placeholder="补充意见或交代执行要点（可选）…"
            value={noteDraft}
            disabled={submitting}
            onChange={(event) => setNoteDraft(event.target.value)}
            onKeyDown={(keyboardEvent) => {
              if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

              keyboardEvent.preventDefault();
              void handleSubmit();
            }}
          />

          {!isBossAdmin && (
            <div className="chk-decision-admin-warn">
              当前账号无管理员权限，仅站点管理员可执行最终拍板提交。
            </div>
          )}

          {cardError.length > 0 && (
            <div className="chk-decision-card-error" role="alert">
              {cardError}
            </div>
          )}

          <button
            type="button"
            className="chk-decision-submit-btn"
            disabled={submitting || selectedKey.length === 0 || !isBossAdmin}
            onClick={() => {
              void handleSubmit();
            }}
          >
            {submitting && '正在提交拍板…'}
            {!submitting && selectedOptionLabel.length > 0 && `立即提交：${selectedOptionLabel}`}
            {!submitting && selectedOptionLabel.length === 0 && '立即提交'}
          </button>
        </div>
      )}

      {!isPending && (
        <div className="chk-decision-resolved-box">
          <div className="chk-decision-resolved-line">
            <span className="chk-decision-resolved-label">最终选择：</span>
            <strong className="chk-decision-resolved-val">
              {findOptionLabelByKey(decision.options, decision.selectedOption ?? '')}
            </strong>
            {decision.resolvedBy !== undefined && decision.resolvedBy.length > 0 && (
              <span className="chk-decision-resolved-meta">
                · {decision.resolvedBy}
              </span>
            )}
            {decision.resolvedAt !== undefined && (
              <span className="chk-decision-resolved-meta">
                · {formatDecisionTimestamp(decision.resolvedAt)}
              </span>
            )}
          </div>
          {decision.note !== undefined && decision.note.length > 0 && (
            <div className="chk-decision-resolved-note">
              补充意见：{decision.note}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * 统一决策拍板中心页面视图：顶部待拍板计数与状态切换 + 390px 单手大按钮决策卡片流。
 * @param props 决策中心列表与交互回调属性。
 * @returns 决策拍板中心 JSX 元素。
 */
export function DecisionCenter(props: DecisionCenterProps): React.JSX.Element {
  const [filterTab, setFilterTab] = React.useState<DecisionFilterTab>('all');

  const orderedCards = React.useMemo(() => {
    const filtered = props.decisions.filter((card) => {
      if (filterTab === 'pending') return card.decision.status === 'pending';
      if (filterTab === 'resolved') return card.decision.status === 'resolved';

      return true;
    });
    if (props.focusCardId === null) return filtered;

    const focusIdx = filtered.findIndex((card) => card.id === props.focusCardId);
    if (focusIdx <= 0) return filtered;

    const focused = filtered[focusIdx];
    if (focused === undefined) return filtered;

    return [focused, ...filtered.slice(0, focusIdx), ...filtered.slice(focusIdx + 1)];
  }, [props.decisions, filterTab, props.focusCardId]);

  const tabSpecs: ReadonlyArray<{
    readonly id: DecisionFilterTab;    /** 标签筛选枚举 */
    readonly label: string;            /** 展示名称 */
    readonly count: number;            /** 条数统计 */
  }> = [
    { id: 'all', label: '全部', count: props.pendingCount + props.resolvedCount },
    { id: 'pending', label: '待拍板', count: props.pendingCount },
    { id: 'resolved', label: '已拍板', count: props.resolvedCount },
  ];

  return (
    <section className="chk-decision-center" aria-label="统一决策拍板中心">
      <header className="chk-decision-header">
        <div className="chk-decision-header-row">
          <button
            type="button"
            className="chk-decision-back-btn"
            onClick={props.onBackToChecklist}
          >
            ← 工作清单
          </button>
          <div className="chk-decision-title-wrap">
            <h1 className="chk-decision-page-title">待拍板决策中心</h1>
            <span className="chk-decision-pending-badge">
              待拍板 {props.pendingCount}
            </span>
          </div>
          <button
            type="button"
            className="chk-decision-refresh-btn"
            title="刷新最新决策卡片"
            aria-label="刷新最新决策卡片"
            onClick={props.onRefresh}
          >
            ↻
          </button>
        </div>

        <div className="chk-decision-tabs" role="tablist" aria-label="决策状态过滤">
          {tabSpecs.map((tabSpec) => {
            const active = filterTab === tabSpec.id;
            let cls = 'chk-decision-tab';
            if (active) {
              cls = 'chk-decision-tab is-active';
            }
            return (
              <button
                key={tabSpec.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cls}
                onClick={() => setFilterTab(tabSpec.id)}
              >
                <span>{tabSpec.label}</span>
                <span className="chk-decision-tab-count">{tabSpec.count}</span>
              </button>
            );
          })}
        </div>
      </header>

      <div className="chk-decision-feed">
        {props.errorText.length > 0 && (
          <div className="chk-decision-banner-error" role="alert">
            {props.errorText}
          </div>
        )}

        {props.loading && orderedCards.length === 0 && (
          <div className="chk-decision-empty">正在加载待拍板决策卡片…</div>
        )}

        {!props.loading && orderedCards.length === 0 && (
          <div className="chk-decision-empty">
            <div>当前没有符合条件的决策卡片</div>
            <button
              type="button"
              className="chk-decision-empty-btn"
              onClick={props.onBackToChecklist}
            >
              回到 CTList 工作清单
            </button>
          </div>
        )}

        {orderedCards.map((card) => (
          <DecisionCardItem
            key={card.id}
            card={card}
            isFocused={props.focusCardId !== null && props.focusCardId === card.id}
            isBossAdmin={props.isBossAdmin}
            nowMs={props.nowMs}
            onResolveDecision={props.onResolveDecision}
            onOpenChecklistItem={props.onOpenChecklistItem}
          />
        ))}
      </div>
    </section>
  );
}
