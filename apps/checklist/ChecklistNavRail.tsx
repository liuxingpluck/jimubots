/**
 * 积木清单最左侧可折叠「虚拟目录与标签筛选栏」（ChecklistNavRail）：
 * - 顶部实时关键词搜索（标题 / 标签 / 块正文），非空时附右侧 × 清空按钮；
 * - 6 大内置虚拟目录单选（全部 / 待办 / 已完成 / AI 可认领 / AI 进行中 / 最近 24 小时），实时精准计数；
 * - 自定义保存虚拟目录（持久化 localStorage，首次预置 3 个高频视图，支持行内命名保存与悬停删除）；
 * - 全量标签多选 AND 筛选云（频次降序、已选置顶高亮、附极简标签过滤框与一键清空筛选）；
 * - 桌面端 220px 固定宽可折叠切回两栏，移动端 <768px 以轻抽屉覆层打开。
 */
import * as React from 'react';
import * as viewStateMod from './ChecklistViewState.ts';
import type {
  FilterableChecklistItem,
  SavedVirtualView,
  SmartViewId,
  TagFacetEntry,
} from './ChecklistViewState.ts';

export * from './ChecklistViewState.ts';

/** 内置虚拟目录静态展示定义。 */
interface SmartViewSpec {
  readonly id: SmartViewId;  /** 虚拟目录标识 */
  readonly label: string;    /** 中文展示名称 */
  readonly icon: string;     /** 简洁图标符号 */
}

/** 左侧虚拟目录与标签筛选栏组件属性。 */
export interface ChecklistNavRailProps {
  readonly desktopOpen: boolean;                           /** 桌面端左栏是否展开 */
  readonly mobileOpen: boolean;                            /** 移动端抽屉是否打开 */
  readonly items: readonly FilterableChecklistItem[];      /** 全量任务列表 */
  readonly nowMs: number;                                  /** 当前毫秒时间戳 */
  readonly smartView: SmartViewId;                         /** 当前选中内置目录 */
  readonly selectedTags: readonly string[];                /** 当前已选多选标签（AND） */
  readonly searchQuery: string;                            /** 当前搜索关键词 */
  readonly activeSavedViewId: string | null;               /** 当前高亮的自定义虚拟目录 ID */
  readonly savedViews: readonly SavedVirtualView[];        /** 自定义虚拟目录列表 */
  readonly smartViewCounts: Record<SmartViewId, number>;   /** 6 大内置目录实时计数 */
  readonly tagFacets: readonly TagFacetEntry[];            /** 全量标签频次聚合列表 */
  readonly hasActiveFilter: boolean;                       /** 当前是否存在任意额外激活筛选 */
  readonly onSearchQueryChange: (nextQuery: string) => void;         /** 搜索关键词变更回调 */
  readonly onSelectSmartView: (viewId: SmartViewId) => void;         /** 选择内置虚拟目录回调 */
  readonly onApplySavedView: (savedView: SavedVirtualView) => void;  /** 应用自定义虚拟目录回调 */
  readonly onSaveCurrentView: (viewName: string) => void;            /** 保存当前筛选为虚拟目录回调 */
  readonly onDeleteSavedView: (viewId: string) => void;              /** 删除自定义虚拟目录回调 */
  readonly onToggleTag: (tagName: string) => void;                   /** 切换标签选中态回调 */
  readonly onClearAllFilters: () => void;                            /** 清空额外筛选并恢复未完成优先视图回调 */
  readonly onCloseMobileDrawer: () => void;                          /** 关闭移动端抽屉回调 */
}

/** 桌面端左侧筛选栏展开状态 localStorage 键名。 */
export const NAV_OPEN_STORAGE_KEY = 'jimubots.checklist.navOpen';

/** 自定义虚拟目录持久化 localStorage 键名。 */
export const SAVED_VIEWS_STORAGE_KEY = 'jimubots.checklist.savedViews';

/** 桌面端最左侧虚拟目录栏固定宽度（像素）。 */
export const NAV_RAIL_WIDTH_PX = 220;

/** 6 大内置虚拟目录展示元数据。 */
const SMART_VIEW_SPECS: readonly SmartViewSpec[] = [
  { id: 'all', label: '全部任务', icon: '📋' },
  { id: 'todo', label: '待办未完成', icon: '○' },
  { id: 'done', label: '已完成', icon: '✓' },
  { id: 'ai_ready', label: 'AI 可认领', icon: '🤖' },
  { id: 'ai_claimed', label: 'AI 进行中', icon: '🔒' },
  { id: 'recent', label: '最近 24 小时', icon: '🕒' },
];

/** 首次无本地配置时预置的 3 个高频自定义虚拟目录。 */
const DEFAULT_SAVED_VIEWS: readonly SavedVirtualView[] = [
  {
    id: 'preset-checklist-self',
    name: '清单自身改造',
    tags: ['清单自身任务'],
  },
  {
    id: 'preset-ai-revenue',
    name: 'AI 赚钱任务',
    tags: ['AI赚钱'],
  },
  {
    id: 'preset-compliance-todo',
    name: '安全与合规待办',
    tags: ['安全合规'],
    smartView: 'todo',
  },
];

/**
 * 从 localStorage 读取桌面端左侧虚拟目录栏展开状态（默认 true）。
 * @returns 是否默认展开。
 */
export function readStoredNavOpen(): boolean {
  try {
    const rawValue = window.localStorage.getItem(NAV_OPEN_STORAGE_KEY);
    if (rawValue === 'false') return false;
    if (rawValue === 'true') return true;
  } catch {
    return true;
  }
  return true;
}

/**
 * 将桌面端左侧虚拟目录栏展开状态写入 localStorage。
 * @param isOpen 当前展开状态。
 */
export function writeStoredNavOpen(isOpen: boolean): void {
  try {
    window.localStorage.setItem(NAV_OPEN_STORAGE_KEY, String(isOpen));
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 校验并净化从 localStorage 读出的单条自定义虚拟目录对象。
 * @param candidate 未知解析值。
 * @returns 合法的 SavedVirtualView 或 null。
 */
function sanitizeSavedViewCandidate(candidate: unknown): SavedVirtualView | null {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return null;

  const rawRecord = candidate as Record<string, unknown>;
  let rawId = '';
  if (typeof rawRecord.id === 'string') {
    rawId = rawRecord.id.trim();
  }
  let rawName = '';
  if (typeof rawRecord.name === 'string') {
    rawName = rawRecord.name.trim();
  }
  if (rawId.length === 0 || rawName.length === 0) return null;

  let smartView: SmartViewId | undefined;
  if (typeof rawRecord.smartView === 'string' && viewStateMod.VALID_SMART_VIEW_IDS.has(rawRecord.smartView)) {
    smartView = rawRecord.smartView as SmartViewId;
  }

  let tags: string[] | undefined;
  if (Array.isArray(rawRecord.tags)) {
    const cleanTags: string[] = [];
    const seenTags = new Set<string>();
    for (const tagEntry of rawRecord.tags) {
      if (typeof tagEntry !== 'string') {
        continue;
      }
      const cleaned = viewStateMod.normalizeChecklistTag(tagEntry);
      if (cleaned.length === 0 || seenTags.has(cleaned)) {
        continue;
      }
      seenTags.add(cleaned);
      cleanTags.push(cleaned);
    }
    if (cleanTags.length > 0) {
      tags = cleanTags;
    }
  }

  let searchQuery: string | undefined;
  if (typeof rawRecord.searchQuery === 'string' && rawRecord.searchQuery.trim().length > 0) {
    searchQuery = rawRecord.searchQuery.trim();
  }

  let color: string | undefined;
  if (typeof rawRecord.color === 'string' && rawRecord.color.trim().length > 0) {
    color = rawRecord.color.trim();
  }

  return {
    id: rawId,
    name: rawName,
    smartView,
    tags,
    searchQuery,
    color,
  };
}

/**
 * 从 localStorage 读取自定义虚拟目录列表（首次为空时返回预置的 3 个高频视图）。
 * @returns 自定义虚拟目录数组。
 */
export function readStoredSavedViews(): SavedVirtualView[] {
  try {
    const rawJson = window.localStorage.getItem(SAVED_VIEWS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return [...DEFAULT_SAVED_VIEWS];

    const parsedValue: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsedValue)) return [...DEFAULT_SAVED_VIEWS];

    const validViews: SavedVirtualView[] = [];
    for (const entry of parsedValue) {
      const sanitized = sanitizeSavedViewCandidate(entry);
      if (sanitized !== null) {
        validViews.push(sanitized);
      }
    }
    return validViews;
  } catch {
    return [...DEFAULT_SAVED_VIEWS];
  }
}

/**
 * 将自定义虚拟目录列表持久化至 localStorage。
 * @param savedViews 最新自定义虚拟目录列表。
 */
export function writeStoredSavedViews(savedViews: readonly SavedVirtualView[]): void {
  try {
    window.localStorage.setItem(SAVED_VIEWS_STORAGE_KEY, JSON.stringify(savedViews));
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 最左侧可折叠「虚拟目录与标签筛选栏」组件。
 * @param props 筛选状态与回调集合。
 * @returns 筛选栏 JSX 元素。
 */
export function ChecklistNavRail(props: ChecklistNavRailProps): React.JSX.Element {
  const [tagFilterDraft, setTagFilterDraft] = React.useState<string>('');
  const [saveInputOpen, setSaveInputOpen] = React.useState<boolean>(false);
  const [saveNameDraft, setSaveNameDraft] = React.useState<string>('');

  const searchIndex = React.useMemo(
    () => viewStateMod.buildChecklistSearchIndex(props.items),
    [props.items],
  );

  //M 实时计算每个自定义虚拟目录的命中条数。
  const savedViewCounts = React.useMemo(() => {
    const countMap = new Map<string, number>();
    for (const savedView of props.savedViews) {
      countMap.set(
        savedView.id,
        viewStateMod.countSavedViewMatches(savedView, props.items, props.nowMs, searchIndex),
      );
    }
    return countMap;
  }, [props.savedViews, props.items, props.nowMs, searchIndex]);

  //M 监听 Esc 关闭移动端抽屉。
  React.useEffect(() => {
    if (!props.mobileOpen) return;

    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key === 'Escape') {
        props.onCloseMobileDrawer();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [props.mobileOpen, props.onCloseMobileDrawer]);

  const canSaveCurrentFilter = props.selectedTags.length > 0 || props.searchQuery.trim().length > 0;

  //M 若用户清空了标签与搜索词，自动收起保存名称行内输入框。
  React.useEffect(() => {
    if (!canSaveCurrentFilter && saveInputOpen) {
      setSaveInputOpen(false);
      setSaveNameDraft('');
    }
  }, [canSaveCurrentFilter, saveInputOpen]);

  //M 组合标签云展示顺序：已选标签置顶高亮，未选标签按频次降序并受 tagFilterDraft 实时过滤。
  const displayedTagFacets = React.useMemo(() => {
    const selectedSet = new Set<string>(props.selectedTags);
    const facetByTag = new Map<string, TagFacetEntry>();
    for (const facet of props.tagFacets) {
      facetByTag.set(facet.tag, facet);
    }

    const filterLower = tagFilterDraft.trim().toLowerCase();
    const pinnedSelected: TagFacetEntry[] = [];
    for (const selectedTag of props.selectedTags) {
      if (filterLower.length > 0 && !selectedTag.toLowerCase().includes(filterLower)) {
        continue;
      }
      const existing = facetByTag.get(selectedTag);
      if (existing !== undefined) {
        pinnedSelected.push(existing);
        continue;
      }
      pinnedSelected.push({ tag: selectedTag, count: 0 });
    }

    const unselectedEntries: TagFacetEntry[] = [];
    for (const facet of props.tagFacets) {
      if (selectedSet.has(facet.tag)) {
        continue;
      }
      if (filterLower.length > 0 && !facet.tag.toLowerCase().includes(filterLower)) {
        continue;
      }
      unselectedEntries.push(facet);
    }
    return [...pinnedSelected, ...unselectedEntries];
  }, [props.tagFacets, props.selectedTags, tagFilterDraft]);

  /** 提交行内新建自定义虚拟目录。 */
  const handleCommitSaveView = (): void => {
    const cleanName = saveNameDraft.trim();
    if (cleanName.length === 0) return;

    props.onSaveCurrentView(cleanName);
    setSaveInputOpen(false);
    setSaveNameDraft('');
  };

  /** 行内命名输入框键盘事件（回车保存，Esc 取消）。 */
  const handleSaveInputKeyDown = (keyboardEvent: React.KeyboardEvent<HTMLInputElement>): void => {
    if (keyboardEvent.key === 'Escape') {
      keyboardEvent.preventDefault();
      setSaveInputOpen(false);
      setSaveNameDraft('');
      return;
    }
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

    keyboardEvent.preventDefault();
    handleCommitSaveView();
  };

  let railClassName = 'chk-nav-rail';
  if (!props.desktopOpen) {
    railClassName = `${railClassName} is-desktop-collapsed`;
  }
  if (props.mobileOpen) {
    railClassName = `${railClassName} is-mobile-open`;
  }

  const selectedTagSet = new Set<string>(props.selectedTags);

  return (
    <>
      {props.mobileOpen && (
        <div
          className="chk-nav-backdrop"
          role="presentation"
          onClick={props.onCloseMobileDrawer}
        />
      )}

      <aside className={railClassName} data-tour="chk-nav-rail" aria-label="虚拟目录与标签筛选栏">
        <div className="chk-nav-head">
          <span className="chk-nav-head-title">视图与筛选</span>
          <div className="chk-nav-head-actions">
            {props.hasActiveFilter && (
              <button
                type="button"
                className="chk-nav-clear-btn"
                title="清空全部筛选条件"
                onClick={props.onClearAllFilters}
              >
                清空筛选
              </button>
            )}
            <button
              type="button"
              className="chk-nav-close-btn"
              aria-label="关闭视图筛选抽屉"
              onClick={props.onCloseMobileDrawer}
            >
              ×
            </button>
          </div>
        </div>

        {/* 顶部实时关键词搜索框 */}
        <div className="chk-nav-search">
          <input
            className="chk-nav-search-input"
            type="text"
            autoComplete="off"
            placeholder="搜索标题、标签或全部块内容…"
            aria-label="搜索标题、标签或全部块内容"
            value={props.searchQuery}
            onChange={(event) => props.onSearchQueryChange(event.target.value)}
          />
          {props.searchQuery.length > 0 && (
            <button
              type="button"
              className="chk-nav-search-clear"
              aria-label="清空搜索关键词"
              title="清空搜索"
              onClick={() => props.onSearchQueryChange('')}
            >
              ×
            </button>
          )}
        </div>

        <div className="chk-nav-scroll">
          {/* 内置 6 大虚拟目录 */}
          <section className="chk-nav-section" aria-label="内置虚拟目录">
            <div className="chk-nav-section-head">
              <span className="chk-nav-section-title">虚拟目录</span>
            </div>
            <div className="chk-nav-list">
              {SMART_VIEW_SPECS.map((spec) => {
                const isActive = props.activeSavedViewId === null && props.smartView === spec.id;
                let itemClassName = 'chk-nav-item';
                if (isActive) {
                  itemClassName = 'chk-nav-item is-active';
                }
                const countValue = props.smartViewCounts[spec.id];
                return (
                  <button
                    key={spec.id}
                    type="button"
                    className={itemClassName}
                    aria-pressed={isActive}
                    onClick={() => props.onSelectSmartView(spec.id)}
                  >
                    <span className="chk-nav-item-icon" aria-hidden="true">
                      {spec.icon}
                    </span>
                    <span className="chk-nav-item-label">{spec.label}</span>
                    <span className="chk-nav-item-count">{countValue}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 自定义虚拟目录（Saved Virtual Views） */}
          <section className="chk-nav-section" aria-label="自定义虚拟目录">
            <div className="chk-nav-section-head">
              <span className="chk-nav-section-title">常用视图</span>
            </div>
            <div className="chk-nav-list">
              {props.savedViews.length === 0 && (
                <div className="chk-nav-empty-hint">选择标签或搜索后可保存视图</div>
              )}
              {props.savedViews.map((savedView) => {
                const isActive = props.activeSavedViewId === savedView.id;
                let rowClassName = 'chk-nav-saved-row';
                if (isActive) {
                  rowClassName = 'chk-nav-saved-row is-active';
                }
                const matchedCount = savedViewCounts.get(savedView.id) ?? 0;
                return (
                  <div key={savedView.id} className={rowClassName}>
                    <button
                      type="button"
                      className="chk-nav-saved-btn"
                      aria-pressed={isActive}
                      onClick={() => props.onApplySavedView(savedView)}
                    >
                      <span className="chk-nav-item-icon" aria-hidden="true">
                        ★
                      </span>
                      <span className="chk-nav-item-label">{savedView.name}</span>
                      <span className="chk-nav-item-count">{matchedCount}</span>
                    </button>
                    <button
                      type="button"
                      className="chk-nav-item-del"
                      title={`删除虚拟目录「${savedView.name}」`}
                      aria-label={`删除虚拟目录「${savedView.name}」`}
                      onClick={(clickEvent) => {
                        clickEvent.stopPropagation();
                        props.onDeleteSavedView(savedView.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>

            {canSaveCurrentFilter && !saveInputOpen && (
              <button
                type="button"
                className="chk-nav-save-btn"
                onClick={() => {
                  setSaveInputOpen(true);
                  setSaveNameDraft('');
                }}
              >
                + 保存当前筛选为虚拟目录
              </button>
            )}

            {canSaveCurrentFilter && saveInputOpen && (
              <div className="chk-nav-save-form">
                <input
                  className="chk-nav-save-input"
                  type="text"
                  autoComplete="off"
                  autoFocus
                  placeholder="输入视图名称，回车保存…"
                  value={saveNameDraft}
                  onChange={(event) => setSaveNameDraft(event.target.value)}
                  onKeyDown={handleSaveInputKeyDown}
                />
                <div className="chk-nav-save-actions">
                  <button
                    type="button"
                    className="chk-nav-save-confirm"
                    disabled={saveNameDraft.trim().length === 0}
                    onClick={handleCommitSaveView}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    className="chk-nav-save-cancel"
                    onClick={() => {
                      setSaveInputOpen(false);
                      setSaveNameDraft('');
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* 全量标签多选筛选云（AND 组合） */}
          <section className="chk-nav-section" aria-label="标签多选筛选云">
            <div className="chk-nav-section-head">
              <span className="chk-nav-section-title">标签筛选</span>
              {props.selectedTags.length > 0 && (
                <span className="chk-nav-section-badge">已选 {props.selectedTags.length}</span>
              )}
            </div>
            <input
              className="chk-nav-tag-search"
              type="text"
              autoComplete="off"
              placeholder="筛选标签…"
              aria-label="筛选标签名"
              value={tagFilterDraft}
              onChange={(event) => setTagFilterDraft(event.target.value)}
            />
            <div className="chk-nav-tag-cloud">
              {displayedTagFacets.length === 0 && (
                <div className="chk-nav-tag-empty">无匹配标签</div>
              )}
              {displayedTagFacets.map((facet) => {
                const isSelected = selectedTagSet.has(facet.tag);
                let chipClassName = 'chk-nav-tag-chip';
                if (isSelected) {
                  chipClassName = 'chk-nav-tag-chip is-selected';
                }
                return (
                  <button
                    key={facet.tag}
                    type="button"
                    className={chipClassName}
                    aria-pressed={isSelected}
                    title={`#${facet.tag}（${String(facet.count)} 条）`}
                    onClick={() => props.onToggleTag(facet.tag)}
                  >
                    <span className="chk-nav-tag-name">#{facet.tag}</span>
                    <span className="chk-nav-tag-count">{facet.count}</span>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </aside>
    </>
  );
}
