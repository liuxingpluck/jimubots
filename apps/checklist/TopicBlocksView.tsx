/**
 * 积木清单「主题块总览」兼容入口视图组件（TopicBlocksView）：
 * - 顶部工具条支持「主题块总览 ⇄ 树形清单 ⇄ 待拍板」无缝切换、分组模式切换（按主题树 / 按标签）、主题过滤与「+ 新建主题块」；
 * - 紧凑统计条一目了然展示主题总数、待办、AI 正在弄、待拍板与已完成；
 * - 每张主题块卡片展示清晰指标行、细进度条、可编辑标签胶囊与「编辑标签」按钮、「▾ 展开任务预览 (N)」主题方块下拉与「进入主题 →」动作；
 * - 严格复用 Checklist.css 4 套内置主题变量，深/浅/护眼模式均保持克制高可读性。
 */
import * as React from 'react';
import * as topicModelMod from './ChecklistTopicModel.ts';
import * as viewStateMod from './ChecklistViewState.ts';

/** 新建顶层树主题任务的提交参数。 */
export interface CreateRootTopicInput {
  readonly title: string;           /** 顶层主题任务标题 */
  readonly tags: readonly string[]; /** 初始标签列表 */
}

/** 新建或更新自定义标签主题块的提交参数。 */
export interface SaveCustomTopicInput {
  readonly name: string;                                  /** 自定义主题块显示名称 */
  readonly tags: readonly string[];                       /** 匹配标签列表（AND） */
  readonly color: topicModelMod.TopicAccentColor;         /** 卡片强调色 */
}

/** 独立可复用的「编辑主题标签」轻量弹窗属性（总览卡片与聚焦条共用）。 */
export interface TopicTagEditModalProps {
  readonly topic: topicModelMod.TopicBlockSummary;                                          /** 待编辑的主题块 */
  readonly tagFacets: readonly viewStateMod.TagFacetEntry[];                                /** 全量已有标签频次建议 */
  readonly saving: boolean;                                                                 /** 是否正在提交保存 */
  readonly onSaveRootTags: (rootItemId: string, nextTags: string[]) => Promise<void>;       /** 保存顶层树根任务标签回调 */
  readonly onSaveCustomTopic: (savedViewId: string, input: SaveCustomTopicInput) => void;   /** 保存自定义标签主题回调 */
  readonly onDeleteCustomTopic: (savedViewId: string) => void;                              /** 删除自定义标签主题回调 */
  readonly onClose: () => void;                                                             /** 关闭弹窗回调 */
}

/** 主题块总览主视图属性。 */
export interface TopicBlocksViewProps {
  readonly blocks: readonly topicModelMod.TopicBlockSummary[];                              /** 当前分组下的主题块列表 */
  readonly overviewStats: topicModelMod.TopicOverviewStats;                                 /** 顶部汇总统计条数据 */
  readonly groupingMode: topicModelMod.TopicGroupingMode;                                   /** 当前分组模式 */
  readonly searchQuery: string;                                                             /** 当前主题过滤关键词 */
  readonly loading: boolean;                                                                /** 是否仍在初始加载中 */
  readonly manualSyncing: boolean;                                                          /** 是否正在手动刷新同步 */
  readonly syncNoticeText: string;                                                          /** 顶部轻提示文本 */
  readonly syncNoticeIsError: boolean;                                                      /** 轻提示是否为错误态 */
  readonly decisionPendingCount: number;                                                    /** 待拍板总数 */
  readonly tagFacets: readonly viewStateMod.TagFacetEntry[];                                /** 全量标签频次建议 */
  readonly themeIconText: string;                                                           /** 主题切换按钮图标 */
  readonly themeAriaLabel: string;                                                          /** 主题切换按钮无障碍说明 */
  readonly currentAuthorName: string;                                                       /** 当前登录用户显示名 */
  readonly onGroupingModeChange: (nextMode: topicModelMod.TopicGroupingMode) => void;       /** 切换分组模式回调 */
  readonly onSearchQueryChange: (nextQuery: string) => void;                                /** 更新主题搜索词回调 */
  readonly onSwitchToTree: () => void;                                                      /** 切换至全量树形清单视图回调 */
  readonly onSwitchToDecisions: () => void;                                                 /** 切换至待拍板决策卡片中心回调 */
  readonly onEnterTopic: (topic: topicModelMod.TopicBlockSummary, focusItemId?: string) => void; /** 进入聚焦主题模式回调 */
  readonly onUpdateRootTags: (rootItemId: string, nextTags: string[]) => Promise<void>;     /** PATCH 更新根任务标签回调 */
  readonly onCreateRootTopic: (input: CreateRootTopicInput) => Promise<void>;               /** POST 创建顶层主题任务回调 */
  readonly onCreateCustomTopic: (input: SaveCustomTopicInput) => void;                      /** 创建自定义标签主题块回调 */
  readonly onUpdateCustomTopic: (savedViewId: string, input: SaveCustomTopicInput) => void; /** 更新自定义标签主题块回调 */
  readonly onDeleteCustomTopic: (savedViewId: string) => void;                              /** 删除自定义标签主题块回调 */
  readonly onManualSync: () => void;                                                        /** 手动同步数据回调 */
  readonly onToggleTheme: () => void;                                                       /** 切换亮暗/护眼主题回调 */
}

/** 主题来源中文角标映射。 */
const TOPIC_KIND_LABEL_MAP: Readonly<Record<topicModelMod.TopicBlockKind, string>> = {
  custom_tag: '标签主题',
  root_tree: '主题树',
  tag_facet: '标签聚合',
  standalone_bucket: '零散汇总',
};

/** 主题强调色中文名称映射（供无障碍标注）。 */
const ACCENT_COLOR_LABEL_MAP: Readonly<Record<topicModelMod.TopicAccentColor, string>> = {
  blue: '晴空蓝',
  violet: '星云紫',
  emerald: '翠青绿',
  amber: '琥珀金',
  rose: '珊瑚红',
  cyan: '青碧蓝',
};

/**
 * 格式化主题最近活跃时间为极简中文提示。
 * @param timestampMs 毫秒时间戳。
 * @returns 如 `04-12 14:30` 或空串。
 */
function formatTopicUpdatedAt(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';

  const dateObj = new Date(timestampMs);
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hours}:${minutes}`;
}

/**
 * 可复用「编辑标签 / 编辑自定义主题块」轻弹窗组件。
 * @param props 弹窗属性。
 * @returns 弹窗 JSX 元素。
 */
export function TopicTagEditModal(props: TopicTagEditModalProps): React.JSX.Element {
  const { topic, tagFacets, saving, onSaveRootTags, onSaveCustomTopic, onDeleteCustomTopic, onClose } = props;
  const isCustomTopic = topic.kind === 'custom_tag' && topic.savedViewId !== undefined;

  const [nameDraft, setNameDraft] = React.useState<string>(topic.title);
  const [colorDraft, setColorDraft] = React.useState<topicModelMod.TopicAccentColor>(topic.color);
  const [tagsDraft, setTagsDraft] = React.useState<string[]>(() => [...topic.tags]);
  const [tagInput, setTagInput] = React.useState<string>('');
  const [errorText, setErrorText] = React.useState<string>('');

  //M Esc 快捷关闭弹窗。
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose, saving]);

  /** 添加单个规范化标签到当前编辑草稿。 */
  const appendTagToDraft = (rawTag: string): void => {
    const cleaned = viewStateMod.normalizeChecklistTag(rawTag);
    if (cleaned.length === 0) return;

    setTagsDraft((prev) => {
      if (prev.some((entry) => entry.toLowerCase() === cleaned.toLowerCase())) {
        return prev;
      }
      return [...prev, cleaned];
    });
    setTagInput('');
    setErrorText('');
  };

  /** 移除草稿中的指定标签。 */
  const removeTagFromDraft = (tagToRemove: string): void => {
    setTagsDraft((prev) => prev.filter((entry) => entry !== tagToRemove));
  };

  /** 提交保存标签或自定义主题配置。 */
  const handleSubmit = async (formEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    formEvent.preventDefault();
    if (saving) return;

    const pendingCleanTag = viewStateMod.normalizeChecklistTag(tagInput);
    const mergedTags = pendingCleanTag.length > 0
      ? topicModelMod.normalizeUniqueTopicTags([...tagsDraft, pendingCleanTag])
      : topicModelMod.normalizeUniqueTopicTags(tagsDraft);

    if (isCustomTopic && topic.savedViewId !== undefined) {
      const cleanName = nameDraft.trim();
      if (cleanName.length === 0) {
        setErrorText('请输入主题名称');
        return;
      }
      if (mergedTags.length === 0) {
        setErrorText('标签主题至少需要保留 1 个标签');
        return;
      }
      onSaveCustomTopic(topic.savedViewId, {
        name: cleanName,
        tags: mergedTags,
        color: colorDraft,
      });
      onClose();
      return;
    }

    if (topic.rootItemId !== undefined) {
      try {
        await onSaveRootTags(topic.rootItemId, mergedTags);
        onClose();
      } catch (saveError: unknown) {
        let message = '主题标签保存失败，请重试';
        if (saveError instanceof Error && saveError.message.trim().length > 0) {
          message = saveError.message.trim();
        }
        setErrorText(message);
      }
    }
  };

  const suggestedFacets = React.useMemo(() => {
    const existingLower = new Set(tagsDraft.map((tag) => tag.toLowerCase()));
    return tagFacets
      .filter((facet) => !existingLower.has(facet.tag.toLowerCase()))
      .slice(0, 12);
  }, [tagFacets, tagsDraft]);

  return (
    <div
      className="chk-topic-modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="chk-topic-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isCustomTopic ? '编辑标签主题块' : '编辑主题标签'}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="chk-topic-modal-head">
          <h3 className="chk-topic-modal-title">
            {isCustomTopic ? '编辑标签主题块' : `编辑主题标签 · ${topic.title}`}
          </h3>
          <button
            type="button"
            className="chk-topic-modal-close"
            aria-label="关闭弹窗"
            disabled={saving}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <form
          className="chk-topic-modal-form"
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          {isCustomTopic && (
            <>
              <label className="chk-topic-field">
                <span className="chk-topic-field-label">主题名称</span>
                <input
                  className="chk-topic-input"
                  type="text"
                  value={nameDraft}
                  placeholder="例如：清单改造、运营增长…"
                  autoFocus
                  onChange={(event) => {
                    setNameDraft(event.target.value);
                    setErrorText('');
                  }}
                />
              </label>

              <div className="chk-topic-field">
                <span className="chk-topic-field-label">主题强调色</span>
                <div className="chk-topic-color-row">
                  {topicModelMod.TOPIC_ACCENT_COLORS.map((colorKey) => {
                    const isSelected = colorDraft === colorKey;
                    return (
                      <button
                        key={colorKey}
                        type="button"
                        className={`chk-topic-color-dot is-color-${colorKey}${isSelected ? ' is-selected' : ''}`}
                        aria-label={ACCENT_COLOR_LABEL_MAP[colorKey]}
                        aria-pressed={isSelected}
                        title={ACCENT_COLOR_LABEL_MAP[colorKey]}
                        onClick={() => setColorDraft(colorKey)}
                      />
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <div className="chk-topic-field">
            <span className="chk-topic-field-label">
              {isCustomTopic ? '匹配标签（满足全部所选标签）' : '根任务标签（将直接写回任务）'}
            </span>
            <div className="chk-topic-edit-tags-box">
              {tagsDraft.length === 0 && (
                <span className="chk-topic-edit-empty">暂未设置标签</span>
              )}
              {tagsDraft.map((tagText) => (
                <span key={tagText} className="chk-topic-edit-tag-chip">
                  <span>#{tagText}</span>
                  <button
                    type="button"
                    className="chk-topic-edit-tag-del"
                    aria-label={`移除标签 ${tagText}`}
                    onClick={() => removeTagFromDraft(tagText)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>

            <div className="chk-topic-tag-add-row">
              <input
                className="chk-topic-input"
                type="text"
                value={tagInput}
                placeholder="输入标签名，回车或点击添加…"
                autoFocus={!isCustomTopic}
                onChange={(event) => setTagInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    appendTagToDraft(tagInput);
                  }
                }}
              />
              <button
                type="button"
                className="chk-topic-btn-secondary"
                disabled={viewStateMod.normalizeChecklistTag(tagInput).length === 0}
                onClick={() => appendTagToDraft(tagInput)}
              >
                + 添加
              </button>
            </div>
          </div>

          {suggestedFacets.length > 0 && (
            <div className="chk-topic-field">
              <span className="chk-topic-field-label">快速点选已有标签</span>
              <div className="chk-topic-suggest-cloud">
                {suggestedFacets.map((facet) => (
                  <button
                    key={facet.tag}
                    type="button"
                    className="chk-topic-suggest-chip"
                    onClick={() => appendTagToDraft(facet.tag)}
                  >
                    <span>#{facet.tag}</span>
                    <span className="chk-topic-suggest-count">{facet.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {errorText.length > 0 && (
            <div className="chk-topic-modal-error" role="alert">
              {errorText}
            </div>
          )}

          <div className="chk-topic-modal-foot">
            {isCustomTopic && topic.savedViewId !== undefined ? (
              <button
                type="button"
                className="chk-topic-btn-danger"
                onClick={() => {
                  if (topic.savedViewId !== undefined) {
                    onDeleteCustomTopic(topic.savedViewId);
                  }
                  onClose();
                }}
              >
                删除此主题块
              </button>
            ) : (
              <span />
            )}
            <div className="chk-topic-modal-actions">
              <button
                type="button"
                className="chk-topic-btn-secondary"
                disabled={saving}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="submit"
                className="chk-topic-btn-primary"
                disabled={saving}
              >
                {saving ? '保存中…' : '保存更改'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

/** 新建主题块弹窗属性。 */
interface CreateTopicModalProps {
  readonly tagFacets: readonly viewStateMod.TagFacetEntry[];
  readonly submitting: boolean;
  readonly onCreateRootTopic: (input: CreateRootTopicInput) => Promise<void>;
  readonly onCreateCustomTopic: (input: SaveCustomTopicInput) => void;
  readonly onClose: () => void;
}

/**
 * 新建主题块弹窗（支持新建真实顶层主题任务，或新建基于标签的聚合主题块）。
 * @param props 弹窗属性。
 * @returns 弹窗 JSX 元素。
 */
function CreateTopicModal(props: CreateTopicModalProps): React.JSX.Element {
  const { tagFacets, submitting, onCreateRootTopic, onCreateCustomTopic, onClose } = props;
  const [createKind, setCreateKind] = React.useState<'root_tree' | 'custom_tag'>('root_tree');
  const [titleDraft, setTitleDraft] = React.useState<string>('');
  const [colorDraft, setColorDraft] = React.useState<topicModelMod.TopicAccentColor>('blue');
  const [tagsDraft, setTagsDraft] = React.useState<string[]>([]);
  const [tagInput, setTagInput] = React.useState<string>('');
  const [errorText, setErrorText] = React.useState<string>('');

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose, submitting]);

  const appendTag = (rawTag: string): void => {
    const cleaned = viewStateMod.normalizeChecklistTag(rawTag);
    if (cleaned.length === 0) return;

    setTagsDraft((prev) => {
      if (prev.some((entry) => entry.toLowerCase() === cleaned.toLowerCase())) {
        return prev;
      }
      return [...prev, cleaned];
    });
    setTagInput('');
    setErrorText('');
  };

  const handleSubmit = async (formEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    formEvent.preventDefault();
    if (submitting) return;

    const cleanTitle = titleDraft.trim();
    if (cleanTitle.length === 0) {
      setErrorText('请输入主题标题');
      return;
    }

    const pendingCleanTag = viewStateMod.normalizeChecklistTag(tagInput);
    const finalTags = pendingCleanTag.length > 0
      ? topicModelMod.normalizeUniqueTopicTags([...tagsDraft, pendingCleanTag])
      : topicModelMod.normalizeUniqueTopicTags(tagsDraft);

    if (createKind === 'custom_tag') {
      if (finalTags.length === 0) {
        setErrorText('标签主题块请至少选择或输入 1 个标签');
        return;
      }
      onCreateCustomTopic({
        name: cleanTitle,
        tags: finalTags,
        color: colorDraft,
      });
      onClose();
      return;
    }

    //M 新建顶层树主题任务：若未填写标签，自动补一个与标题关联的标签或直接建根任务。
    const rootTags = finalTags.length > 0 ? finalTags : [cleanTitle.slice(0, 18)];
    await onCreateRootTopic({
      title: cleanTitle,
      tags: rootTags,
    });
    onClose();
  };

  const suggestedFacets = React.useMemo(() => {
    const existingLower = new Set(tagsDraft.map((tag) => tag.toLowerCase()));
    return tagFacets
      .filter((facet) => !existingLower.has(facet.tag.toLowerCase()))
      .slice(0, 12);
  }, [tagFacets, tagsDraft]);

  return (
    <div
      className="chk-topic-modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="chk-topic-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新建主题块"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="chk-topic-modal-head">
          <h3 className="chk-topic-modal-title">新建主题块</h3>
          <button
            type="button"
            className="chk-topic-modal-close"
            aria-label="关闭弹窗"
            disabled={submitting}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="chk-topic-create-tabs" role="tablist" aria-label="新建主题类型">
          <button
            type="button"
            role="tab"
            aria-selected={createKind === 'root_tree'}
            className={`chk-topic-create-tab${createKind === 'root_tree' ? ' is-active' : ''}`}
            onClick={() => {
              setCreateKind('root_tree');
              setErrorText('');
            }}
          >
            🌳 顶层主题任务
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={createKind === 'custom_tag'}
            className={`chk-topic-create-tab${createKind === 'custom_tag' ? ' is-active' : ''}`}
            onClick={() => {
              setCreateKind('custom_tag');
              setErrorText('');
            }}
          >
            🏷 标签聚合主题块
          </button>
        </div>

        <form
          className="chk-topic-modal-form"
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          <p className="chk-topic-create-hint">
            {createKind === 'root_tree'
              ? '创建一条新的顶层根任务（服务端持久存储），可在其下继续拆分子任务并实时聚合进度。'
              : '按标签规则自动汇总匹配的任务，与左侧「常用视图」双向兼容、互不重复建表。'}
          </p>

          <label className="chk-topic-field">
            <span className="chk-topic-field-label">主题标题</span>
            <input
              className="chk-topic-input"
              type="text"
              autoFocus
              value={titleDraft}
              placeholder={createKind === 'root_tree' ? '例如：Q2 官网改版项目' : '例如：前端交互优化'}
              onChange={(event) => {
                setTitleDraft(event.target.value);
                setErrorText('');
              }}
            />
          </label>

          {createKind === 'custom_tag' && (
            <div className="chk-topic-field">
              <span className="chk-topic-field-label">主题强调色</span>
              <div className="chk-topic-color-row">
                {topicModelMod.TOPIC_ACCENT_COLORS.map((colorKey) => {
                  const isSelected = colorDraft === colorKey;
                  return (
                    <button
                      key={colorKey}
                      type="button"
                      className={`chk-topic-color-dot is-color-${colorKey}${isSelected ? ' is-selected' : ''}`}
                      aria-label={ACCENT_COLOR_LABEL_MAP[colorKey]}
                      aria-pressed={isSelected}
                      title={ACCENT_COLOR_LABEL_MAP[colorKey]}
                      onClick={() => setColorDraft(colorKey)}
                    />
                  );
                })}
              </div>
            </div>
          )}

          <div className="chk-topic-field">
            <span className="chk-topic-field-label">
              {createKind === 'custom_tag' ? '聚合标签（必填）' : '关联标签（可选，不填默认以标题生成）'}
            </span>
            <div className="chk-topic-edit-tags-box">
              {tagsDraft.length === 0 && (
                <span className="chk-topic-edit-empty">尚未添加标签</span>
              )}
              {tagsDraft.map((tagText) => (
                <span key={tagText} className="chk-topic-edit-tag-chip">
                  <span>#{tagText}</span>
                  <button
                    type="button"
                    className="chk-topic-edit-tag-del"
                    aria-label={`移除标签 ${tagText}`}
                    onClick={() => setTagsDraft((prev) => prev.filter((item) => item !== tagText))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
            <div className="chk-topic-tag-add-row">
              <input
                className="chk-topic-input"
                type="text"
                value={tagInput}
                placeholder="输入标签名，回车或点添加…"
                onChange={(event) => setTagInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    appendTag(tagInput);
                  }
                }}
              />
              <button
                type="button"
                className="chk-topic-btn-secondary"
                disabled={viewStateMod.normalizeChecklistTag(tagInput).length === 0}
                onClick={() => appendTag(tagInput)}
              >
                + 添加
              </button>
            </div>
          </div>

          {suggestedFacets.length > 0 && (
            <div className="chk-topic-field">
              <span className="chk-topic-field-label">已有标签快捷点选</span>
              <div className="chk-topic-suggest-cloud">
                {suggestedFacets.map((facet) => (
                  <button
                    key={facet.tag}
                    type="button"
                    className="chk-topic-suggest-chip"
                    onClick={() => appendTag(facet.tag)}
                  >
                    <span>#{facet.tag}</span>
                    <span className="chk-topic-suggest-count">{facet.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {errorText.length > 0 && (
            <div className="chk-topic-modal-error" role="alert">
              {errorText}
            </div>
          )}

          <div className="chk-topic-modal-foot">
            <span />
            <div className="chk-topic-modal-actions">
              <button
                type="button"
                className="chk-topic-btn-secondary"
                disabled={submitting}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="submit"
                className="chk-topic-btn-primary"
                disabled={submitting}
              >
                {submitting ? '创建中…' : '创建主题块'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * 积木清单「主题块总览」入口视图组件。
 * @param props 视图数据与回调集合。
 * @returns 主题块总览全屏工作台 JSX 元素。
 */
export function TopicBlocksView(props: TopicBlocksViewProps): React.JSX.Element {
  const [expandedTopicIds, setExpandedTopicIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [editingTopic, setEditingTopic] = React.useState<topicModelMod.TopicBlockSummary | null>(null);
  const [savingTags, setSavingTags] = React.useState<boolean>(false);
  const [createModalOpen, setCreateModalOpen] = React.useState<boolean>(false);
  const [creatingTopic, setCreatingTopic] = React.useState<boolean>(false);

  /** 切换单张主题卡片下拉预览折叠态。 */
  const handleTogglePreview = (
    clickEvent: React.MouseEvent<HTMLButtonElement>,
    topicId: string,
  ): void => {
    clickEvent.stopPropagation();
    setExpandedTopicIds((prev) => {
      const next = new Set(prev);
      if (next.has(topicId)) {
        next.delete(topicId);
      } else {
        next.add(topicId);
      }
      return next;
    });
  };

  /** 包装根任务标签 PATCH 保存状态。 */
  const handleSaveRootTags = async (rootItemId: string, nextTags: string[]): Promise<void> => {
    setSavingTags(true);
    try {
      await props.onUpdateRootTags(rootItemId, nextTags);
    } finally {
      setSavingTags(false);
    }
  };

  /** 包装新建顶层树主题任务提交状态。 */
  const handleCreateRootTopic = async (input: CreateRootTopicInput): Promise<void> => {
    setCreatingTopic(true);
    try {
      await props.onCreateRootTopic(input);
    } finally {
      setCreatingTopic(false);
    }
  };

  const { overviewStats } = props;

  return (
    <div className="chk-topic-page" data-tour="chk-topic-blocks">
      {/* 顶部工具栏：模式切换 + 分组切换 + 过滤 + 新建主题块 */}
      <header className="chk-topic-header">
        <div className="chk-topic-header-inner">
          <div className="chk-topic-brand-group">
            <h1 className="chk-topic-brand">CTList</h1>
            <div className="chk-topic-mode-switch" role="navigation" aria-label="清单入口视图切换">
              <button
                type="button"
                className="chk-topic-mode-btn is-active"
                aria-current="page"
              >
                🧩 主题块总览
              </button>
              <button
                type="button"
                className="chk-topic-mode-btn"
                title="切换至传统全量树形清单视图"
                onClick={props.onSwitchToTree}
              >
                🌲 树形清单
              </button>
              <button
                type="button"
                className="chk-topic-mode-btn"
                title="进入极简大按钮待拍板决策卡片视图"
                onClick={props.onSwitchToDecisions}
              >
                <span>⚡ 待拍板</span>
                {props.decisionPendingCount > 0 && (
                  <span className="chk-view-switch-badge">{props.decisionPendingCount}</span>
                )}
              </button>
            </div>
          </div>

          <div className="chk-topic-toolbar-right">
            <div className="chk-topic-group-switch" role="group" aria-label="主题块分组方式">
              <button
                type="button"
                className={`chk-topic-group-btn${props.groupingMode === 'root_and_custom' ? ' is-active' : ''}`}
                aria-pressed={props.groupingMode === 'root_and_custom'}
                onClick={() => props.onGroupingModeChange('root_and_custom')}
              >
                按主题树
              </button>
              <button
                type="button"
                className={`chk-topic-group-btn${props.groupingMode === 'by_tag' ? ' is-active' : ''}`}
                aria-pressed={props.groupingMode === 'by_tag'}
                onClick={() => props.onGroupingModeChange('by_tag')}
              >
                按标签
              </button>
            </div>

            <div className="chk-topic-search-wrap">
              <input
                type="text"
                className="chk-topic-search-input"
                placeholder="筛选主题或标签…"
                aria-label="筛选主题或标签"
                value={props.searchQuery}
                onChange={(event) => props.onSearchQueryChange(event.target.value)}
              />
              {props.searchQuery.length > 0 && (
                <button
                  type="button"
                  className="chk-topic-search-clear"
                  aria-label="清空主题筛选"
                  onClick={() => props.onSearchQueryChange('')}
                >
                  ×
                </button>
              )}
            </div>

            <button
              type="button"
              className="chk-topic-create-btn"
              onClick={() => setCreateModalOpen(true)}
            >
              + 新建主题块
            </button>

            <button
              type="button"
              className={`chk-sync-btn${props.manualSyncing ? ' is-syncing' : ''}`}
              disabled={props.manualSyncing}
              title="立即同步最新数据"
              aria-label="立即同步最新数据"
              onClick={props.onManualSync}
            >
              <span className="chk-sync-glyph" aria-hidden="true">↻</span>
            </button>

            <button
              type="button"
              className="chk-theme-btn"
              title={props.themeAriaLabel}
              aria-label={props.themeAriaLabel}
              onClick={props.onToggleTheme}
            >
              {props.themeIconText}
            </button>

            <span className="chk-topic-user-pill" title={`当前账号：${props.currentAuthorName}`}>
              👤 {props.currentAuthorName}
            </span>
          </div>
        </div>
      </header>

      {props.syncNoticeText.length > 0 && (
        <div
          className={`chk-topic-notice${props.syncNoticeIsError ? ' is-error' : ''}`}
          role="status"
          aria-live="polite"
        >
          {props.syncNoticeText}
        </div>
      )}

      {/* 主滚动容器：紧凑汇总条 + 主题块响应式网格 */}
      <main className="chk-topic-main">
        <div className="chk-topic-container">
          <section className="chk-topic-summary-strip" aria-label="全局任务进度汇总">
            <div className="chk-topic-summary-item">
              <span className="chk-topic-summary-label">主题块</span>
              <strong className="chk-topic-summary-val">{overviewStats.topicCount}</strong>
            </div>
            <div className="chk-topic-summary-item">
              <span className="chk-topic-summary-label">待办 / 总任务</span>
              <strong className="chk-topic-summary-val">
                {overviewStats.todoCount}
                <span className="chk-topic-summary-sub"> / {overviewStats.totalItems}</span>
              </strong>
            </div>
            <div
              className={`chk-topic-summary-item${overviewStats.activeClaimCount > 0 ? ' is-claim-hot' : ''}`}
            >
              <span className="chk-topic-summary-label">AI 正在弄</span>
              <strong className="chk-topic-summary-val">{overviewStats.activeClaimCount}</strong>
            </div>
            <button
              type="button"
              className={`chk-topic-summary-item is-clickable${overviewStats.pendingDecisionCount > 0 ? ' is-decision-hot' : ''}`}
              title="点击前往待拍板决策卡片中心"
              onClick={props.onSwitchToDecisions}
            >
              <span className="chk-topic-summary-label">待拍板</span>
              <strong className="chk-topic-summary-val">{overviewStats.pendingDecisionCount}</strong>
            </button>
            <div className="chk-topic-summary-item">
              <span className="chk-topic-summary-label">已完成</span>
              <strong className="chk-topic-summary-val is-done">{overviewStats.doneCount}</strong>
            </div>
          </section>

          {props.loading && props.blocks.length === 0 && (
            <div className="chk-topic-empty-state">正在加载主题块总览…</div>
          )}

          {!props.loading && props.blocks.length === 0 && (
            <div className="chk-topic-empty-state">
              {props.searchQuery.trim().length > 0 ? (
                <>
                  <p>未找到匹配「{props.searchQuery.trim()}」的主题块</p>
                  <button
                    type="button"
                    className="chk-topic-btn-secondary"
                    onClick={() => props.onSearchQueryChange('')}
                  >
                    清空筛选词
                  </button>
                </>
              ) : (
                <>
                  <p>当前还没有主题块，可以新建主题块或切到树形清单直接记录事项</p>
                  <div className="chk-topic-empty-actions">
                    <button
                      type="button"
                      className="chk-topic-btn-primary"
                      onClick={() => setCreateModalOpen(true)}
                    >
                      + 新建主题块
                    </button>
                    <button
                      type="button"
                      className="chk-topic-btn-secondary"
                      onClick={props.onSwitchToTree}
                    >
                      切到树形清单
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {props.blocks.length > 0 && (
            <section className="chk-topic-grid" aria-label="主题块卡片网格">
              {props.blocks.map((block) => {
                const isExpanded = expandedTopicIds.has(block.id);
                const visibleTags = block.tags.slice(0, 6);
                const hiddenTagCount = Math.max(0, block.tags.length - visibleTags.length);
                const updatedLabel = formatTopicUpdatedAt(block.latestUpdatedAt);
                const previewCount = block.previewTasks.length;

                return (
                  <article
                    key={block.id}
                    className={`chk-topic-card is-accent-${block.color}${block.kind === 'standalone_bucket' ? ' is-bucket' : ''}`}
                    data-topic-id={block.id}
                  >
                    <div
                      className="chk-topic-card-body"
                      role="button"
                      tabIndex={0}
                      onClick={() => props.onEnterTopic(block)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          props.onEnterTopic(block);
                        }
                      }}
                    >
                      <div className="chk-topic-card-head">
                        <div className="chk-topic-card-title-wrap">
                          <span className={`chk-topic-kind-badge is-kind-${block.kind}`}>
                            {TOPIC_KIND_LABEL_MAP[block.kind]}
                          </span>
                          <h2 className="chk-topic-card-title" title={block.title}>
                            {block.title}
                          </h2>
                        </div>

                        {block.canEditTags && (
                          <button
                            type="button"
                            className="chk-topic-edit-btn"
                            title="编辑该主题标签"
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.stopPropagation();
                              }
                            }}
                            onClick={(event) => {
                              event.stopPropagation();
                              setEditingTopic(block);
                            }}
                          >
                            🏷 编辑标签
                          </button>
                        )}
                      </div>

                      {/* 可编辑标签胶囊行 */}
                      <div className="chk-topic-tags-row">
                        {visibleTags.map((tagText) => (
                          <span key={tagText} className="chk-topic-tag-pill">
                            #{tagText}
                          </span>
                        ))}
                        {hiddenTagCount > 0 && (
                          <span className="chk-topic-tag-more">+{hiddenTagCount}</span>
                        )}
                        {visibleTags.length === 0 && block.canEditTags && (
                          <button
                            type="button"
                            className="chk-topic-tag-add-inline"
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.stopPropagation();
                              }
                            }}
                            onClick={(event) => {
                              event.stopPropagation();
                              setEditingTopic(block);
                            }}
                          >
                            + 添加标签
                          </button>
                        )}
                        {updatedLabel.length > 0 && (
                          <span className="chk-topic-updated-time">{updatedLabel}</span>
                        )}
                      </div>

                      {/* 清晰指标行（总任务 / 待办 / 正在弄 / 待拍板 / 已完成） */}
                      <div className="chk-topic-stats-row">
                        <span className="chk-topic-stat-pill">
                          总任务 <strong>{block.totalCount}</strong>
                        </span>
                        <span className="chk-topic-stat-pill is-todo">
                          待办 <strong>{block.todoCount}</strong>
                        </span>
                        <span
                          className={`chk-topic-stat-pill${block.activeClaimCount > 0 ? ' is-claim-active' : ''}`}
                        >
                          正在弄 <strong>{block.activeClaimCount}</strong>
                        </span>
                        <span
                          className={`chk-topic-stat-pill${block.pendingDecisionCount > 0 ? ' is-decision-active' : ''}`}
                        >
                          待拍板 <strong>{block.pendingDecisionCount}</strong>
                        </span>
                        <span className="chk-topic-stat-pill is-done">
                          已完成 <strong>{block.doneCount}</strong>
                        </span>
                      </div>

                      {/* 细进度条 */}
                      <div className="chk-topic-progress-row" aria-label={`完成进度 ${String(block.progressPct)}%`}>
                        <div className="chk-topic-progress-track">
                          <div
                            className="chk-topic-progress-fill"
                            style={{ width: `${String(block.progressPct)}%` }}
                          />
                        </div>
                        <span className="chk-topic-progress-pct">{block.progressPct}%</span>
                      </div>
                    </div>

                    {/* 卡片底栏：主题方块下拉预览开关 + 进入主题按钮 */}
                    <div className="chk-topic-card-foot">
                      {previewCount > 0 ? (
                        <button
                          type="button"
                          className={`chk-topic-preview-toggle${isExpanded ? ' is-open' : ''}`}
                          aria-expanded={isExpanded}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.stopPropagation();
                            }
                          }}
                          onClick={(event) => handleTogglePreview(event, block.id)}
                        >
                          {isExpanded ? '▴ 收起' : `▾ 展开任务预览 (${String(previewCount)})`}
                        </button>
                      ) : (
                        <span className="chk-topic-preview-empty-label">暂无待办任务</span>
                      )}

                      <button
                        type="button"
                        className="chk-topic-enter-btn"
                        onClick={() => props.onEnterTopic(block)}
                      >
                        进入主题 →
                      </button>
                    </div>

                    {/* 主题方块下拉展开的任务预览列表 */}
                    {isExpanded && previewCount > 0 && (
                      <div className="chk-topic-preview-drawer" role="list" aria-label={`${block.title}任务预览`}>
                        {block.previewTasks.map((task) => (
                          <button
                            key={task.id}
                            type="button"
                            role="listitem"
                            className={`chk-topic-preview-item${task.done ? ' is-done' : ''}`}
                            onClick={() => props.onEnterTopic(block, task.id)}
                          >
                            <span className="chk-topic-preview-dot" aria-hidden="true">
                              {task.done ? '✓' : '○'}
                            </span>
                            <span className="chk-topic-preview-title" title={task.title}>
                              {task.title}
                            </span>
                            <span className="chk-topic-preview-badges">
                              {task.hasPendingDecision && (
                                <span className="chk-topic-mini-badge is-decision">⚡ 待拍板</span>
                              )}
                              {task.isClaimed && (
                                <span className="chk-topic-mini-badge is-claim">
                                  🔒 {task.claimAgent ?? 'AI'}
                                </span>
                              )}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })}
            </section>
          )}
        </div>
      </main>

      {editingTopic !== null && (
        <TopicTagEditModal
          topic={editingTopic}
          tagFacets={props.tagFacets}
          saving={savingTags}
          onSaveRootTags={handleSaveRootTags}
          onSaveCustomTopic={props.onUpdateCustomTopic}
          onDeleteCustomTopic={props.onDeleteCustomTopic}
          onClose={() => setEditingTopic(null)}
        />
      )}

      {createModalOpen && (
        <CreateTopicModal
          tagFacets={props.tagFacets}
          submitting={creatingTopic}
          onCreateRootTopic={handleCreateRootTopic}
          onCreateCustomTopic={props.onCreateCustomTopic}
          onClose={() => setCreateModalOpen(false)}
        />
      )}
    </div>
  );
}
