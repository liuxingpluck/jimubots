/**
 * JimuBots v0.8.005 极致清爽版任务清单（TasksView）：
 * - 顶部单行宽大「统一标签 + 模糊搜索栏」（内嵌 #标签 胶囊 Token + 严格 AND 检索 + 标签快选浮层）；
 * - 左侧内置视图 + 动态组合筛选视图 + 核心标签速览（160..280px 拖拽调宽）；
 * - 中间滴答清单风格「单行回车快建 + 38px 紧凑单行任务列表」（240..560px 拖拽调宽）；
 * - 右侧宽敞详情区（flex: 1; min-width: 420px）：自定义枚举下拉标签（#属性.值）+ Tiptap 3 秒自动保存正文 + 原子接力跟帖。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import * as sharedUi from '@web/SharedUi';
import * as tiptapComposer from '@web/TiptapComposer';
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** 任务详情字段与草稿停手自动保存防抖等待时长（3 秒）。 */
export const AUTO_SAVE_IDLE_MS = 3000;

/** 供顶层主动立即保存当前任务脏改动并落盘草稿的函数签名。 */
export type FlushTasksSaveFn = () => Promise<boolean>;

/** 任务正文自动保存轻量状态枚举。 */
type BodyAutoSaveStatus = 'idle' | 'editing' | 'saving' | 'saved' | 'error';

/** 局部更新任务可选控制项。 */
interface PatchTaskOptions {
  readonly silentError?: boolean;    /** 静默跳过全局失败 toast（由调用方自行在局部标红展示） */
}

/** 交互引导驱动工作清单聚焦指令（清单态或详情态）。 */
export interface TasksGuideFocusCommand {
  readonly focus: 'list' | 'detail';    /** 目标聚焦区（list 清单列表 / detail 任务详情） */
  readonly seq: number;                 /** 自增指令序号 */
}

/** TasksView 组件入参契约。 */
export interface TasksViewProps {
  readonly active: boolean;                                               /** 当前主模式是否激活 */
  readonly botList: readonly types.BotProfile[];                          /** 动态机器人清单（用于跟帖身份选择） */
  readonly isCompactViewport: boolean;                                    /** 是否为手机端窄屏（< 768px） */
  readonly standaloneWorkbench?: boolean;                                 /** 是否处于独立工作台路径（.../workbench/） */
  readonly refreshNonce?: number;                                         /** 外部鉴权变更触发的强制刷新计数器 */
  readonly guideFocusCommand?: TasksGuideFocusCommand;                    /** 交互引导触发切换清单/详情聚焦指令 */
  readonly onDirtyStateChange?: (dirty: boolean) => void;                 /** 存在未落盘任务编辑脏态变化通知 */
  readonly flushSaveRef?: react.MutableRefObject<FlushTasksSaveFn | null>;  /** 供顶层主动触发一次立即保存的句柄 */
  readonly onMobileDetailOpenChange?: (open: boolean) => void;            /** 手机端全屏任务详情显隐变化通知 */
}

/** 跟帖角色标签与颜色映射（遵循 JM003 禁 switch）。 */
const REPLY_ROLE_META: Readonly<
  Record<types.TaskReplyRole, { readonly label: string; readonly color: string }>
> = {
  boss: { label: '管理员', color: 'gold' },      /** 管理员审批与定调 */
  human: { label: '人工', color: 'green' },      /** 人工协同记录 */
  bot: { label: 'AI 助手', color: 'blue' },      /** 机器人接力回复 */
};

/** 枚举属性组可选主题色标列表。 */
const ENUM_GROUP_COLOR_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: 'blue', label: '靛蓝 (blue)' },
  { value: 'gold', label: '琥珀 (gold)' },
  { value: 'purple', label: '紫罗兰 (purple)' },
  { value: 'cyan', label: '青碧 (cyan)' },
  { value: 'green', label: '翠绿 (green)' },
  { value: 'magenta', label: '玫红 (magenta)' },
];

/** 左侧内置核心视图定义清单。 */
const BUILTIN_SCOPE_ITEMS: ReadonlyArray<{
  readonly scope: types.BuiltinTaskScope;    /** 内置视图键名 */
  readonly label: string;                    /** 中文展示标题 */
  readonly icon: string;                     /** 轻量前缀图标 */
}> = [
  { scope: 'all', label: '全部任务', icon: '📋' },
  { scope: 'pinned', label: '常驻入口', icon: '📌' },
  { scope: 'active', label: '待办 / 进行中', icon: '⏳' },
  { scope: 'done', label: '已完成', icon: '✅' },
];

/**
 * 格式化本地备份快照文件名时间戳 `YYYYMMDD-HHmm`。
 * @param timestampMs 毫秒时间戳。
 * @returns 文件名时间戳片段。
 */
function formatBackupFileStamp(timestampMs: number): string {
  const d = new Date(timestampMs);
  const padTwo = (n: number): string => String(n).padStart(2, '0');
  const y = String(d.getFullYear());
  const mo = padTwo(d.getMonth() + 1);
  const day = padTwo(d.getDate());
  const hh = padTwo(d.getHours());
  const mm = padTwo(d.getMinutes());
  return `${y}${mo}${day}-${hh}${mm}`;
}

/**
 * 格式化 409 占坑锁冲突的可读中文提示。
 * @param err 捕获到的异常对象。
 * @returns 面向用户的冲突描述。
 */
function formatTaskActionError(err: unknown): string {
  if (err instanceof api.JimuApiError && err.statusCode === 409 && err.conflicts !== undefined) {
    if (err.conflicts.length > 0) {
      const detailText = err.conflicts
        .map((c) => `${c.lockTag}（被 ${c.title || c.taskId} 占用）`)
        .join('、');
      return `占坑互斥锁冲突 (409)：${detailText}`;
    }
  }
  return sharedUi.getReadableError(err);
}

/**
 * 判断任务是否命中指定左侧内置核心视图。
 * @param taskRecord 待检查任务记录。
 * @param scope 内置视图类型。
 * @returns 命中返回 true。
 */
function matchesBuiltinScope(taskRecord: types.TaskRecord, scope: types.BuiltinTaskScope): boolean {
  if (scope === 'all') return true;

  if (scope === 'pinned') {
    if (taskRecord.pinnedEntry === true) return true;

    return taskRecord.tags.some((tag) => api.normalizeTagLabel(tag) === '常驻入口');
  }
  if (scope === 'done') return taskRecord.status === 'done';

  return taskRecord.status !== 'done' && taskRecord.status !== 'cancelled';
}

/**
 * 判断一条任务记录是否命中指定的动态标签筛选器（支持 AND / OR 与 NOT 排除标签）。
 * @param taskRecord 待检查任务。
 * @param filterView 动态筛选器规则。
 * @returns 命中返回 true。
 */
function matchesSavedFilterView(
  taskRecord: types.TaskRecord,
  filterView: types.SavedTaskFilterView,
): boolean {
  const tagSet = new Set(taskRecord.tags.map((tag) => api.normalizeTagLabel(tag).toLowerCase()));
  const statusVal = api.getEnumTagValue(taskRecord, '状态');
  if (statusVal !== undefined) {
    tagSet.add(`状态.${statusVal}`.toLowerCase());
  }
  const prioVal = api.getEnumTagValue(taskRecord, '优先级');
  if (prioVal !== undefined) {
    tagSet.add(`优先级.${prioVal}`.toLowerCase());
  }
  const typeVal = api.getEnumTagValue(taskRecord, '类型');
  if (typeVal !== undefined) {
    tagSet.add(`类型.${typeVal}`.toLowerCase());
  }
  const agentVal = api.getEnumTagValue(taskRecord, '中控');
  if (agentVal !== undefined) {
    tagSet.add(`中控.${agentVal}`.toLowerCase());
  }

  //G 优先拦截命中排除标签（NOT）的任务。
  for (const excluded of filterView.excludeTags) {
    const cleanExcluded = api.normalizeTagLabel(excluded).toLowerCase();
    if (cleanExcluded.length > 0 && tagSet.has(cleanExcluded)) return false;
  }

  const requiredTags = filterView.includeTags
    .map((tag) => api.normalizeTagLabel(tag).toLowerCase())
    .filter((tag) => tag.length > 0);
  if (requiredTags.length === 0) return true;

  if (filterView.matchMode === 'or') return requiredTags.some((reqTag) => tagSet.has(reqTag));

  return requiredTags.every((reqTag) => tagSet.has(reqTag));
}

/**
 * 判断标签是否属于任一已配置枚举属性组（即以 `组名.` 开头）。
 * @param tagName 已归一化标签文本。
 * @param enumGroups 已配置枚举属性组列表。
 * @returns 属于枚举属性标签返回 true。
 */
function isEnumPrefixedTag(tagName: string, enumGroups: readonly types.EnumTagGroupDef[]): boolean {
  const lowerTag = api.normalizeTagLabel(tagName).toLowerCase();
  for (const group of enumGroups) {
    const prefix = `${api.normalizeTagLabel(group.name).toLowerCase()}.`;
    if (prefix.length > 1 && lowerTag.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * 统计任务集合中全部标签出现频次（按频次降序、字典序升序），用于左侧标签速览与搜索快选。
 * @param taskList 全量任务列表。
 * @param filterViews 自定义筛选器列表（补录尚未出现在任务里的标签）。
 * @returns `[标签名, 计数]` 排序数组。
 */
function buildTagFrequencyList(
  taskList: readonly types.TaskRecord[],
  filterViews: readonly types.SavedTaskFilterView[],
): Array<readonly [string, number]> {
  const countMap = new Map<string, number>();
  for (const taskItem of taskList) {
    const seenInTask = new Set<string>();
    for (const rawTag of taskItem.tags) {
      const cleanTag = api.normalizeTagLabel(rawTag);
      if (cleanTag.length === 0 || seenInTask.has(cleanTag)) {
        continue;
      }
      seenInTask.add(cleanTag);
      countMap.set(cleanTag, (countMap.get(cleanTag) ?? 0) + 1);
    }
  }
  for (const viewItem of filterViews) {
    for (const incTag of viewItem.includeTags) {
      const cleanInc = api.normalizeTagLabel(incTag);
      if (cleanInc.length > 0 && !countMap.has(cleanInc)) {
        countMap.set(cleanInc, 0);
      }
    }
  }
  return [...countMap.entries()].sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1];

    return left[0].localeCompare(right[0]);
  });
}

//=== 1. 顶部统一标签 + 模糊搜索栏组件 ===

/** 顶部统一标签+模糊搜索栏属性。 */
interface UnifiedTagSearchBarProps {
  readonly selectedTags: readonly string[];                           /** 框内已固化的 #标签 胶囊列表 */
  readonly searchInputText: string;                                   /** 当前自由输入文本 */
  readonly enumTagGroups: readonly types.EnumTagGroupDef[];           /** 枚举下拉标签组配置 */
  readonly tagFrequencies: ReadonlyArray<readonly [string, number]>;  /** 当前任务高频标签频次列表 */
  readonly onChangeSelectedTags: (nextTags: string[]) => void;        /** 更新已选标签胶囊列表回调 */
  readonly onChangeSearchInput: (nextText: string) => void;           /** 更新输入文本回调 */
}

/**
 * 顶部宽大统一标签 + 模糊搜索栏：
 * 内嵌 `#标签 ×` 胶囊、输入 `#xxx` + 空格/回车自动转胶囊、空输入 Backspace 退删、聚焦/点 `#` 弹出清爽标签快选浮层。
 * @param props 组件属性。
 * @returns 统一搜索栏容器。
 */
function UnifiedTagSearchBar(props: UnifiedTagSearchBarProps): react.JSX.Element {
  const [popoverOpen, setPopoverOpen] = react.useState<boolean>(false);
  const rootRef = react.useRef<HTMLDivElement | null>(null);
  const inputRef = react.useRef<HTMLInputElement | null>(null);

  //M 点击外部区域或按 Escape 时自动收起标签快选浮层。
  react.useEffect(() => {
    if (!popoverOpen) return;

    const handlePointerDown = (ev: PointerEvent): void => {
      const rootEl = rootRef.current;
      if (rootEl === null) return;
      if (ev.target instanceof Node && rootEl.contains(ev.target)) return;

      setPopoverOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [popoverOpen]);

  /** 切换单个标签在搜索框胶囊中的选中状态（存在则移出，不存在则加入）。 */
  const handleToggleTagToken = (rawTag: string): void => {
    const cleanTag = api.normalizeTagLabel(rawTag);
    if (cleanTag.length === 0) return;

    const lowerTarget = cleanTag.toLowerCase();
    const exists = props.selectedTags.some((t) => t.toLowerCase() === lowerTarget);
    if (exists) {
      props.onChangeSelectedTags(props.selectedTags.filter((t) => t.toLowerCase() !== lowerTarget));
      return;
    }
    props.onChangeSelectedTags(api.normalizeTagList([...props.selectedTags, cleanTag]));
  };

  /** 监测用户输入：若结尾键入 `#标签 `（空格结束）则立即抽为胶囊 Token。 */
  const handleInputTextChange = (nextRaw: string): void => {
    const trailingTagMatch = /(?:^|\s)#([^\s#]+)\s$/u.exec(nextRaw);
    if (trailingTagMatch !== null && trailingTagMatch[1] !== undefined) {
      const extractedTag = api.normalizeTagLabel(trailingTagMatch[1]);
      if (extractedTag.length > 0) {
        const nextTags = api.normalizeTagList([...props.selectedTags, extractedTag]);
        props.onChangeSelectedTags(nextTags);
        const remainder = nextRaw.slice(0, nextRaw.length - trailingTagMatch[0].length).trimStart();
        props.onChangeSearchInput(remainder);
        return;
      }
    }
    props.onChangeSearchInput(nextRaw);
    if (nextRaw.includes('#')) {
      setPopoverOpen(true);
    }
  };

  /** 处理键盘交互：回车固化 `#xxx` 胶囊，空文本 Backspace 删除最后一个胶囊，Escape 收起浮层。 */
  const handleInputKeyDown = (ev: react.KeyboardEvent<HTMLInputElement>): void => {
    if (ev.key === 'Escape') {
      setPopoverOpen(false);
      return;
    }
    if (ev.key === 'Backspace' && props.searchInputText.length === 0 && props.selectedTags.length > 0) {
      ev.preventDefault();
      props.onChangeSelectedTags(props.selectedTags.slice(0, -1));
      return;
    }
    if (ev.key === 'Enter') {
      const hashTokenMatch = /(?:^|\s)#([^\s#]+)$/u.exec(props.searchInputText.trimEnd());
      if (hashTokenMatch !== null && hashTokenMatch[1] !== undefined) {
        ev.preventDefault();
        const extractedTag = api.normalizeTagLabel(hashTokenMatch[1]);
        if (extractedTag.length > 0) {
          props.onChangeSelectedTags(api.normalizeTagList([...props.selectedTags, extractedTag]));
          const trimmedEnd = props.searchInputText.trimEnd();
          const remainder = trimmedEnd.slice(0, trimmedEnd.length - hashTokenMatch[0].length).trim();
          props.onChangeSearchInput(remainder);
        }
      }
    }
  };

  //M 若输入框末尾正在键入 `#xxx`，用该片段实时过滤下方快选浮层里的候选标签。
  const activeHashMatch = /(?:^|\s)#([^\s#]*)$/u.exec(props.searchInputText);
  let tagFilterKeyword = '';
  if (activeHashMatch !== null && activeHashMatch[1] !== undefined) {
    tagFilterKeyword = activeHashMatch[1].trim().toLowerCase();
  }

  /** 从快选浮层点击标签后若末尾存在未完成的 `#xxx` 片段则一并清理干净。 */
  const handlePickPopoverTag = (tagName: string): void => {
    handleToggleTagToken(tagName);
    if (activeHashMatch !== null) {
      const cleanedRemainder = props.searchInputText
        .slice(0, props.searchInputText.length - activeHashMatch[0].length)
        .trim();
      props.onChangeSearchInput(cleanedRemainder);
    }
    inputRef.current?.focus();
  };

  const selectedLowerSet = new Set(props.selectedTags.map((t) => t.toLowerCase()));
  const freeTagEntries = props.tagFrequencies.filter(([tagName]) => {
    if (isEnumPrefixedTag(tagName, props.enumTagGroups)) return false;
    if (tagFilterKeyword.length === 0) return true;

    return tagName.toLowerCase().includes(tagFilterKeyword);
  });

  const hasAnyFilter = props.selectedTags.length > 0 || props.searchInputText.trim().length > 0;
  let searchPlaceholder = '搜索标题、正文，或输入 #标签 筛选（全部条件 AND）…';
  if (props.selectedTags.length > 0) {
    searchPlaceholder = '继续输入关键词或 #标签…';
  }

  return (
    <div ref={rootRef} className="jb-unified-search" data-tour="tasks-unified-search">
      <div
        className="jb-unified-search__box"
        data-focused={popoverOpen}
        onClick={() => {
          inputRef.current?.focus();
          setPopoverOpen(true);
        }}
      >
        <antdIcons.SearchOutlined className="jb-unified-search__icon" />
        <div className="jb-unified-search__tokens">
          {props.selectedTags.map((tagName) => (
            <span key={tagName} className="jb-search-token-pill">
              <span className="jb-search-token-pill__text">#{tagName}</span>
              <button
                type="button"
                className="jb-search-token-pill__del"
                aria-label={`移除筛选标签 ${tagName}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  handleToggleTagToken(tagName);
                }}
              >
                ×
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            type="text"
            className="jb-unified-search__input"
            autoComplete="off"
            name="jb-task-search-query"
            value={props.searchInputText}
            placeholder={searchPlaceholder}
            onFocus={() => setPopoverOpen(true)}
            onChange={(ev) => handleInputTextChange(ev.target.value)}
            onKeyDown={handleInputKeyDown}
          />
        </div>
        <div className="jb-unified-search__tools">
          <antd.Tooltip title="快速选择 #标签（严格 AND 组合）">
            <button
              type="button"
              className="jb-unified-search__hash-btn"
              data-active={popoverOpen}
              aria-label="展开标签快选面板"
              onClick={(ev) => {
                ev.stopPropagation();
                setPopoverOpen((prev) => !prev);
                inputRef.current?.focus();
              }}
            >
              #
            </button>
          </antd.Tooltip>
          {hasAnyFilter && (
            <antd.Tooltip title="清空全部检索与标签条件">
              <button
                type="button"
                className="jb-unified-search__clear-btn"
                aria-label="清空全部筛选"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onChangeSelectedTags([]);
                  props.onChangeSearchInput('');
                }}
              >
                <antdIcons.CloseOutlined />
              </button>
            </antd.Tooltip>
          )}
        </div>
      </div>

      {/* 聚焦或点 # 弹出的分组标签快选浮层（枚举属性组 + 高频自由标签） */}
      {popoverOpen && (
        <div className="jb-search-tag-popover" role="listbox" aria-label="标签快选浮层">
          <div className="jb-search-tag-popover__head">
            <span>点选 #标签加入搜索栏（全部条件默认 AND）</span>
            <button
              type="button"
              className="jb-search-tag-popover__close"
              onClick={() => setPopoverOpen(false)}
            >
              收起
            </button>
          </div>

          <div className="jb-search-tag-popover__body">
            {props.enumTagGroups.map((group) => {
              const matchingOpts = group.options.filter((optVal) => {
                if (tagFilterKeyword.length === 0) return true;

                const fullLabel = `${group.name}.${optVal}`.toLowerCase();
                return fullLabel.includes(tagFilterKeyword);
              });
              if (matchingOpts.length === 0) return null;

              return (
                <div key={group.id} className="jb-search-tag-group">
                  <span className="jb-search-tag-group__name">{group.name}</span>
                  <div className="jb-search-tag-group__pills">
                    {matchingOpts.map((optVal) => {
                      const fullTag = `${group.name}.${optVal}`;
                      const isActive = selectedLowerSet.has(fullTag.toLowerCase());
                      return (
                        <button
                          key={fullTag}
                          type="button"
                          className="jb-search-pick-pill"
                          data-active={isActive}
                          data-color={group.color ?? 'blue'}
                          onClick={() => handlePickPopoverTag(fullTag)}
                        >
                          #{fullTag}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {freeTagEntries.length > 0 && (
              <div className="jb-search-tag-group">
                <span className="jb-search-tag-group__name">高频标签</span>
                <div className="jb-search-tag-group__pills">
                  {freeTagEntries.slice(0, 24).map(([tagName, hitCount]) => {
                    const isActive = selectedLowerSet.has(tagName.toLowerCase());
                    return (
                      <button
                        key={tagName}
                        type="button"
                        className="jb-search-pick-pill"
                        data-active={isActive}
                        onClick={() => handlePickPopoverTag(tagName)}
                      >
                        <span>#{tagName}</span>
                        {hitCount > 0 && (
                          <span className="jb-search-pick-pill__count">{String(hitCount)}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

//=== 2. 自定义枚举下拉标签属性设置弹窗 ===

/** 标签属性设置弹窗属性。 */
interface EnumTagGroupsModalProps {
  readonly open: boolean;                                               /** 弹窗是否显示 */
  readonly groups: readonly types.EnumTagGroupDef[];                    /** 当前已配置的枚举标签组 */
  readonly onCancel: () => void;                                        /** 关闭弹窗回调 */
  readonly onSave: (nextGroups: types.EnumTagGroupDef[]) => void;       /** 保存配置回调 */
}

/**
 * 「⚙️ 标签属性设置」弹窗：自由增删改枚举下拉标签组名、下拉选项与主题色，保存后即时生效。
 * @param props 组件属性。
 * @returns AntD Modal 组件。
 */
function EnumTagGroupsModal(props: EnumTagGroupsModalProps): react.JSX.Element {
  const [draftGroups, setDraftGroups] = react.useState<types.EnumTagGroupDef[]>([]);
  const [newGroupName, setNewGroupName] = react.useState<string>('');
  const [newGroupOptionsText, setNewGroupOptionsText] = react.useState<string>('');
  const [newGroupColor, setNewGroupColor] = react.useState<string>('blue');

  react.useEffect(() => {
    if (!props.open) return;

    setDraftGroups(
      props.groups.map((g) => ({
        id: g.id,
        name: g.name,
        options: [...g.options],
        color: g.color ?? 'blue',
      })),
    );
    setNewGroupName('');
    setNewGroupOptionsText('');
    setNewGroupColor('blue');
  }, [props.open, props.groups]);

  /** 新增一组自定义枚举下拉标签。 */
  const handleAddGroup = (): void => {
    const cleanName = api.normalizeTagLabel(newGroupName).replace(/\./gu, '');
    if (cleanName.length === 0) return;

    const duplicate = draftGroups.some((g) => g.name.toLowerCase() === cleanName.toLowerCase());
    if (duplicate) return;

    const parsedOpts = api.normalizeTagList(
      newGroupOptionsText
        .split(/[,，、\s]+/u)
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    );
    const nextGroup: types.EnumTagGroupDef = {
      id: `enum_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      options: parsedOpts,
      color: newGroupColor,
    };
    setDraftGroups((prev) => [...prev, nextGroup]);
    setNewGroupName('');
    setNewGroupOptionsText('');
  };

  /** 更新单组枚举标签的选项、名称或颜色。 */
  const handleUpdateGroup = (
    groupId: string,
    patch: Partial<Pick<types.EnumTagGroupDef, 'name' | 'options' | 'color'>>,
  ): void => {
    setDraftGroups((prev) =>
      prev.map((item) => {
        if (item.id !== groupId) return item;

        return {
          id: item.id,
          name: patch.name ?? item.name,
          options: patch.options ?? item.options,
          color: patch.color ?? item.color,
        };
      }),
    );
  };

  /** 删除指定枚举标签组。 */
  const handleDeleteGroup = (groupId: string): void => {
    setDraftGroups((prev) => prev.filter((item) => item.id !== groupId));
  };

  /** 归一化校验并保存全部枚举标签组。 */
  const handleConfirmSave = (): void => {
    const cleanedGroups: types.EnumTagGroupDef[] = [];
    const seen = new Set<string>();
    for (const groupItem of draftGroups) {
      const cleanName = api.normalizeTagLabel(groupItem.name).replace(/\./gu, '');
      if (cleanName.length === 0 || seen.has(cleanName.toLowerCase())) {
        continue;
      }
      seen.add(cleanName.toLowerCase());
      cleanedGroups.push({
        id: groupItem.id,
        name: cleanName,
        options: api.normalizeTagList(groupItem.options),
        color: groupItem.color ?? 'blue',
      });
    }
    props.onSave(cleanedGroups);
  };

  return (
    <antd.Modal
      open={props.open}
      title="⚙️ 标签属性设置（自定义枚举下拉标签）"
      width={620}
      onCancel={props.onCancel}
      footer={[
        <antd.Button
          key="reset"
          onClick={() => setDraftGroups(api.cloneDefaultEnumTagGroups())}
        >
          恢复默认 4 组
        </antd.Button>,
        <antd.Button key="cancel" onClick={props.onCancel}>
          取消
        </antd.Button>,
        <antd.Button key="save" type="primary" onClick={handleConfirmSave}>
          保存属性配置
        </antd.Button>,
      ]}
    >
      <div className="jb-enum-modal">
        <p className="jb-enum-modal__hint">
          每组枚举属性自动以 <code>#属性名.值</code> 写入任务标签（如 <code>#状态.进行中</code>、
          <code>#优先级.P0</code>），并在右侧详情顶部生成轻巧下拉选择器与搜索栏快选组。
        </p>

        <div className="jb-enum-modal__list">
          {draftGroups.map((groupItem) => (
            <div key={groupItem.id} className="jb-enum-modal__card">
              <div className="jb-enum-modal__card-head">
                <antd.Input
                  size="small"
                  autoComplete="off"
                  style={{ width: 132 }}
                  value={groupItem.name}
                  placeholder="属性组名"
                  onChange={(ev) => handleUpdateGroup(groupItem.id, { name: ev.target.value })}
                />
                <antd.Select
                  size="small"
                  style={{ width: 130 }}
                  value={groupItem.color ?? 'blue'}
                  options={[...ENUM_GROUP_COLOR_OPTIONS]}
                  onChange={(nextColor) => handleUpdateGroup(groupItem.id, { color: nextColor })}
                />
                <antd.Popconfirm
                  title={`删除属性组「${groupItem.name}」？`}
                  description="仅移除下拉属性组定义，不会删除任务已有标签。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => handleDeleteGroup(groupItem.id)}
                >
                  <antd.Button
                    size="small"
                    type="text"
                    danger
                    icon={<antdIcons.DeleteOutlined />}
                    style={{ marginLeft: 'auto' }}
                    aria-label={`删除属性组 ${groupItem.name}`}
                  />
                </antd.Popconfirm>
              </div>
              <antd.Select
                mode="tags"
                size="small"
                style={{ width: '100%' }}
                value={[...groupItem.options]}
                placeholder="输入选项值后回车添加（可多选或删除）…"
                tokenSeparators={[',', '，', ' ']}
                onChange={(nextOpts) => handleUpdateGroup(groupItem.id, { options: api.normalizeTagList(nextOpts) })}
              />
            </div>
          ))}
        </div>

        <div className="jb-enum-modal__add">
          <span className="jb-enum-modal__add-title">+ 新建自定义属性标签组</span>
          <div className="jb-enum-modal__add-row">
            <antd.Input
              size="small"
              autoComplete="off"
              style={{ width: 132 }}
              value={newGroupName}
              placeholder="组名（如 项目）"
              onChange={(ev) => setNewGroupName(ev.target.value)}
            />
            <antd.Input
              size="small"
              autoComplete="off"
              style={{ flex: 1, minWidth: 160 }}
              value={newGroupOptionsText}
              placeholder="下拉选项（逗号或空格分隔，如 v0.8, 知识库, 官网）"
              onChange={(ev) => setNewGroupOptionsText(ev.target.value)}
              onPressEnter={handleAddGroup}
            />
            <antd.Select
              size="small"
              style={{ width: 112 }}
              value={newGroupColor}
              options={[...ENUM_GROUP_COLOR_OPTIONS]}
              onChange={(val) => setNewGroupColor(val)}
            />
            <antd.Button
              size="small"
              type="primary"
              icon={<antdIcons.PlusOutlined />}
              disabled={newGroupName.trim().length === 0}
              onClick={handleAddGroup}
            >
              添加
            </antd.Button>
          </div>
        </div>
      </div>
    </antd.Modal>
  );
}

//=== 3. 自定义动态标签筛选器新建/编辑弹窗 ===

/** 动态标签筛选器编辑/新建弹窗属性。 */
interface FilterViewModalProps {
  readonly open: boolean;                                               /** 弹窗是否显示 */
  readonly editingView: types.SavedTaskFilterView | undefined;          /** 正在编辑的筛选器（新建为 undefined） */
  readonly availableTags: readonly string[];                            /** 已有标签候选项 */
  readonly onCancel: () => void;                                        /** 关闭弹窗回调 */
  readonly onSave: (savedView: types.SavedTaskFilterView) => void;      /** 保存提交回调 */
}

/**
 * 新建或编辑动态标签筛选器弹窗（支持名称、AND/OR 组合逻辑、包含标签与 NOT 排除标签）。
 * @param props 组件属性。
 * @returns AntD Modal 组件。
 */
function FilterViewModal(props: FilterViewModalProps): react.JSX.Element {
  const [viewName, setViewName] = react.useState('');
  const [matchMode, setMatchMode] = react.useState<types.TaskFilterMatchMode>('and');
  const [includeTags, setIncludeTags] = react.useState<string[]>([]);
  const [excludeTags, setExcludeTags] = react.useState<string[]>([]);

  react.useEffect(() => {
    if (!props.open) return;

    if (props.editingView !== undefined) {
      setViewName(props.editingView.name);
      setMatchMode(props.editingView.matchMode);
      setIncludeTags([...props.editingView.includeTags]);
      setExcludeTags([...props.editingView.excludeTags]);
      return;
    }
    setViewName('');
    setMatchMode('and');
    setIncludeTags([]);
    setExcludeTags([]);
  }, [props.open, props.editingView]);

  const tagOptions = props.availableTags.map((tag) => ({ value: tag, label: `#${tag}` }));

  /** 校验名称后保存筛选器规则。 */
  const handleSave = (): void => {
    const cleanName = viewName.trim();
    if (cleanName.length === 0) return;

    const viewId = props.editingView?.id ?? `flt_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`;
    props.onSave({
      id: viewId,
      name: cleanName,
      includeTags: api.normalizeTagList(includeTags),
      excludeTags: api.normalizeTagList(excludeTags),
      matchMode,
    });
  };

  let modalTitle = '新建动态筛选视图';
  if (props.editingView !== undefined) {
    modalTitle = `编辑视图「${props.editingView.name}」`;
  }

  return (
    <antd.Modal
      open={props.open}
      title={modalTitle}
      okText="保存视图"
      cancelText="取消"
      okButtonProps={{ disabled: viewName.trim().length === 0 }}
      onOk={handleSave}
      onCancel={props.onCancel}
    >
      <div className="jb-modal-form">
        <div className="jb-form-field">
          <label className="jb-form-label">视图名称</label>
          <antd.Input
            autoComplete="off"
            value={viewName}
            placeholder="例如：待拍板 / AI 协同 / 本周重点"
            onChange={(ev) => setViewName(ev.target.value)}
            onPressEnter={handleSave}
          />
        </div>

        <div className="jb-form-field">
          <label className="jb-form-label">多标签组合模式</label>
          <antd.Segmented
            value={matchMode}
            options={[
              { label: 'AND（且：包含全部所选标签）', value: 'and' },
              { label: 'OR（或：包含任一标签）', value: 'or' },
            ]}
            onChange={(val) => {
              if (val === 'or') {
                setMatchMode('or');
                return;
              }
              setMatchMode('and');
            }}
          />
        </div>

        <div className="jb-form-field">
          <label className="jb-form-label">包含标签（支持 `#属性.值` 或普通标签）</label>
          <antd.Select
            mode="tags"
            style={{ width: '100%' }}
            value={includeTags}
            placeholder="输入标签名（自动忽略前导 #）…"
            options={tagOptions}
            onChange={(nextList) => setIncludeTags(api.normalizeTagList(nextList))}
          />
        </div>

        <div className="jb-form-field">
          <label className="jb-form-label">排除标签 NOT（可选：命中任一则隐藏）</label>
          <antd.Select
            mode="tags"
            style={{ width: '100%' }}
            value={excludeTags}
            placeholder="可选：输入要排除的标签…"
            options={tagOptions}
            onChange={(nextList) => setExcludeTags(api.normalizeTagList(nextList))}
          />
        </div>
      </div>
    </antd.Modal>
  );
}

//=== 4. 左侧动态筛选面板（内置核心视图 + 动态筛选视图 + 核心标签速览） ===

/** 左侧筛选面板属性。 */
interface TaskFilterSidebarProps {
  readonly tasks: readonly types.TaskRecord[];                        /** 全量任务（用于实时计数） */
  readonly activeScope: types.BuiltinTaskScope;                       /** 当前选中的内置视图 */
  readonly filterViews: readonly types.SavedTaskFilterView[];         /** 自定义动态筛选视图清单 */
  readonly activeViewId: string | undefined;                          /** 当前选中的自定义筛选视图 ID */
  readonly selectedSearchTags: readonly string[];                     /** 顶部搜索栏当前激活的 #标签 列表 */
  readonly tagFrequencies: ReadonlyArray<readonly [string, number]>;  /** 高频标签列表 */
  readonly onSelectScope: (nextScope: types.BuiltinTaskScope) => void;  /** 选中内置核心视图回调 */
  readonly onSelectView: (viewId: string) => void;                    /** 选中自定义视图回调 */
  readonly onToggleQuickTag: (tagName: string) => void;               /** 点击核心标签推入/移出搜索栏回调 */
  readonly onOpenCreateView: () => void;                              /** 新建动态筛选视图回调 */
  readonly onEditView: (view: types.SavedTaskFilterView) => void;     /** 编辑动态筛选视图回调 */
  readonly onDeleteView: (viewId: string) => void;                    /** 删除动态筛选视图回调 */
}

/**
 * 左侧清爽 3 分区筛选面板：内置核心视图 + 动态筛选视图（悬停显操作）+ 核心标签速览（点击即进搜索栏 AND）。
 * @param props 组件属性。
 * @returns 筛选侧栏 DOM。
 */
function TaskFilterSidebar(props: TaskFilterSidebarProps): react.JSX.Element {
  const [tagsFolded, setTagsFolded] = react.useState<boolean>(false);
  const [showAllTags, setShowAllTags] = react.useState<boolean>(false);

  const selectedLowerSet = new Set(props.selectedSearchTags.map((t) => t.toLowerCase()));
  let visibleTags: ReadonlyArray<readonly [string, number]> = props.tagFrequencies.slice(0, 16);
  if (showAllTags) {
    visibleTags = props.tagFrequencies;
  }

  return (
    <div className="jb-tasks-filter-panel">
      <div className="jb-scroll-list jb-sidebar-scroll">
        {/* 分区 1：内置核心视图 */}
        <div className="jb-sidebar-block">
          <div className="jb-section-head">
            <span className="jb-section-head__title">核心视图</span>
          </div>
          {BUILTIN_SCOPE_ITEMS.map((item) => {
            const isSelected = props.activeViewId === undefined && props.activeScope === item.scope;
            const scopeCount = props.tasks.filter((t) => matchesBuiltinScope(t, item.scope)).length;
            return (
              <button
                key={item.scope}
                type="button"
                className="jb-filter-view-item"
                data-active={isSelected}
                onClick={() => props.onSelectScope(item.scope)}
              >
                <span className="jb-filter-view-item__name">
                  <span aria-hidden="true">{item.icon}</span>
                  <span>{item.label}</span>
                </span>
                <span className="jb-filter-view-item__count">{String(scopeCount)}</span>
              </button>
            );
          })}
        </div>

        {/* 分区 2：动态筛选视图（自定义组合视图） */}
        <div className="jb-sidebar-block">
          <div className="jb-section-head">
            <span className="jb-section-head__title">动态筛选视图</span>
            <antd.Tooltip title="新建自定义标签筛选视图">
              <antd.Button
                type="text"
                size="small"
                className="jb-sidebar-add-btn"
                icon={<antdIcons.PlusOutlined />}
                aria-label="新建动态筛选视图"
                onClick={props.onOpenCreateView}
              />
            </antd.Tooltip>
          </div>

          {props.filterViews.length === 0 && (
            <div className="jb-filter-empty">点右上角 + 创建自定义标签视图</div>
          )}

          {props.filterViews.map((filterView) => {
            const isSelected = props.activeViewId === filterView.id;
            const hitCount = props.tasks.filter((t) => matchesSavedFilterView(t, filterView)).length;
            return (
              <div
                key={filterView.id}
                className="jb-filter-view-card"
                data-active={isSelected}
                role="button"
                tabIndex={0}
                onClick={() => props.onSelectView(filterView.id)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    props.onSelectView(filterView.id);
                  }
                }}
              >
                <div className="jb-filter-view-card__top">
                  <span className="jb-filter-view-card__title">{filterView.name}</span>
                  <span className="jb-filter-view-card__right">
                    <span className="jb-filter-view-card__actions">
                      <antd.Button
                        type="text"
                        size="small"
                        className="jb-filter-action-btn"
                        icon={<antdIcons.EditOutlined />}
                        aria-label={`编辑筛选器 ${filterView.name}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          props.onEditView(filterView);
                        }}
                      />
                      <antd.Popconfirm
                        title={`删除视图「${filterView.name}」？`}
                        okText="删除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={(ev) => {
                          ev?.stopPropagation();
                          props.onDeleteView(filterView.id);
                        }}
                        onCancel={(ev) => ev?.stopPropagation()}
                      >
                        <antd.Button
                          type="text"
                          size="small"
                          className="jb-filter-action-btn jb-filter-action-btn--delete"
                          icon={<antdIcons.DeleteOutlined />}
                          aria-label={`删除筛选器 ${filterView.name}`}
                          onClick={(ev) => ev.stopPropagation()}
                        />
                      </antd.Popconfirm>
                    </span>
                    <span className="jb-filter-view-item__count">{String(hitCount)}</span>
                  </span>
                </div>

                <div className="jb-filter-view-card__conds">
                  <span className="jb-filter-logic-pill">{filterView.matchMode.toUpperCase()}</span>
                  {filterView.includeTags.map((incTag) => (
                    <span key={`inc-${incTag}`} className="jb-filter-tag-mini">
                      #{incTag}
                    </span>
                  ))}
                  {filterView.excludeTags.map((excTag) => (
                    <span key={`exc-${excTag}`} className="jb-filter-tag-mini jb-filter-tag-mini--not">
                      !#{excTag}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        {/* 分区 3：核心标签速览（折叠/紧凑列，点击即进顶部搜索栏 AND 筛选） */}
        <div className="jb-sidebar-block">
          <div className="jb-section-head">
            <button
              type="button"
              className="jb-sidebar-fold-btn"
              onClick={() => setTagsFolded((prev) => !prev)}
            >
              {tagsFolded && <antdIcons.RightOutlined />}
              {!tagsFolded && <antdIcons.DownOutlined />}
              <span className="jb-section-head__title">核心标签 ({String(props.tagFrequencies.length)})</span>
            </button>
          </div>

          {!tagsFolded && (
            <div className="jb-sidebar-tag-list">
              {visibleTags.length === 0 && (
                <div className="jb-filter-empty">暂无标签</div>
              )}
              {visibleTags.map(([tagName, tagCount]) => {
                const isActive = selectedLowerSet.has(tagName.toLowerCase());
                let actionVerb = '加入';
                if (isActive) {
                  actionVerb = '取消';
                }
                return (
                  <button
                    key={tagName}
                    type="button"
                    className="jb-sidebar-tag-row"
                    data-active={isActive}
                    title={`点击${actionVerb} #${tagName} 筛选`}
                    onClick={() => props.onToggleQuickTag(tagName)}
                  >
                    <span className="jb-sidebar-tag-row__name">#{tagName}</span>
                    <span className="jb-sidebar-tag-row__count">{String(tagCount)}</span>
                  </button>
                );
              })}
              {props.tagFrequencies.length > 16 && (
                <button
                  type="button"
                  className="jb-sidebar-tag-more"
                  onClick={() => setShowAllTags((prev) => !prev)}
                >
                  {showAllTags && '收起低频标签'}
                  {!showAllTags && `展开其余 ${String(props.tagFrequencies.length - 16)} 个标签`}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

//=== 5. 右侧极致清爽任务详情与接力跟帖面板 ===

/** 局部更新任务回调签名。 */
type PatchTaskFn = (
  taskId: string,
  patch: types.UpdateTaskInput,
  options?: PatchTaskOptions,
) => Promise<void>;

/** 右侧任务详情与接力跟帖面板属性。 */
interface TaskDetailPaneProps {
  readonly taskRecord: types.TaskRecord | undefined;                      /** 当前选中任务 */
  readonly botList: readonly types.BotProfile[];                          /** 动态机器人清单 */
  readonly enumTagGroups: readonly types.EnumTagGroupDef[];               /** 自定义枚举下拉标签组 */
  readonly savingTask: boolean;                                           /** 是否正在持久化任务变更 */
  readonly isCompactViewport: boolean;                                    /** 是否手机端窄屏 */
  readonly onBackToList: () => void;                                      /** 手机端返回清单回调 */
  readonly onPatchTask: PatchTaskFn;                                      /** 局部更新任务回调 */
  readonly onTaskReplaced: (updatedTask: types.TaskRecord) => void;       /** 原子追加回复后替换最新任务回调 */
  readonly onDeleteTask: (taskId: string) => Promise<void>;               /** 删除任务回调 */
  readonly onQuickFilterTag: (tagName: string) => void;                   /** 点击标签加入顶部搜索框回调 */
  readonly onOpenEnumSettings: () => void;                                /** 打开枚举标签属性设置弹窗回调 */
  readonly onDirtyStateChange?: (dirty: boolean) => void;                 /** 未保存编辑脏态上报回调 */
  readonly flushSaveRef?: react.MutableRefObject<FlushTasksSaveFn | null>;  /** 供顶层主动触发一次立即保存的句柄 */
}

/**
 * 右侧极致清爽任务详情面板：
 * 极简标题 + 1 行自定义枚举下拉标签（`#属性.值`）与自由标签 + 宽敞 3 秒自动保存正文 + 原子接力跟帖。
 * @param props 组件属性。
 * @returns 右侧详情与跟帖区 DOM。
 */
function TaskDetailPane(props: TaskDetailPaneProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const { taskRecord } = props;

  const [titleDraft, setTitleDraft] = react.useState<string>(taskRecord?.title ?? '');
  const [bodyDraft, setBodyDraft] = react.useState<string>(taskRecord?.description ?? '');
  const [bodySyncNonce, setBodySyncNonce] = react.useState<number>(0);
  const [titleDirty, setTitleDirty] = react.useState<boolean>(false);
  const [bodyDirty, setBodyDirty] = react.useState<boolean>(false);
  const [bodySaveStatus, setBodySaveStatus] = react.useState<BodyAutoSaveStatus>('idle');
  const [bodySavedAt, setBodySavedAt] = react.useState<number | undefined>(undefined);
  const [bodySaveError, setBodySaveError] = react.useState<string | undefined>(undefined);
  const [inFlightFieldSaves, setInFlightFieldSaves] = react.useState<number>(0);
  const [newTagInput, setNewTagInput] = react.useState<string>('');
  const [bodyExpanded, setBodyExpanded] = react.useState<boolean>(true);
  const [sendingReply, setSendingReply] = react.useState<boolean>(false);
  const [replyIdentity, setReplyIdentity] = react.useState<types.TaskReplyIdentity>(() =>
    api.loadTaskReplyIdentity(),
  );

  const repliesVirtuosoRef = react.useRef<virtuoso.VirtuosoHandle | null>(null);
  const replyComposerRef = react.useRef<tiptapComposer.TiptapComposerHandle | null>(null);
  const prevTaskRecordRef = react.useRef<types.TaskRecord | undefined>(taskRecord);
  const lastSyncedUpdatedAtRef = react.useRef<number | undefined>(taskRecord?.updatedAt);
  const titleDraftRef = react.useRef<string>(taskRecord?.title ?? '');
  const bodyDraftRef = react.useRef<string>(taskRecord?.description ?? '');
  const titleDirtyRef = react.useRef<boolean>(false);
  const bodyDirtyRef = react.useRef<boolean>(false);
  const titleTimerRef = react.useRef<number | undefined>(undefined);
  const bodyTimerRef = react.useRef<number | undefined>(undefined);
  const inFlightTitleRef = react.useRef<{ readonly taskId: string; readonly value: string } | undefined>(undefined);
  const inFlightBodyRef = react.useRef<{ readonly taskId: string; readonly value: string } | undefined>(undefined);
  const inFlightPromisesRef = react.useRef<Set<Promise<boolean>>>(new Set());
  const onPatchTaskRef = react.useRef<PatchTaskFn>(props.onPatchTask);
  const onDirtyStateChangeRef = react.useRef<((dirty: boolean) => void) | undefined>(props.onDirtyStateChange);

  onPatchTaskRef.current = props.onPatchTask;
  onDirtyStateChangeRef.current = props.onDirtyStateChange;

  /** 清除标题自动保存定时器。 */
  const clearTitleTimer = react.useCallback((): void => {
    if (titleTimerRef.current !== undefined) {
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = undefined;
    }
  }, []);

  /** 清除正文自动保存定时器。 */
  const clearBodyTimer = react.useCallback((): void => {
    if (bodyTimerRef.current !== undefined) {
      window.clearTimeout(bodyTimerRef.current);
      bodyTimerRef.current = undefined;
    }
  }, []);

  /** 一次性清除全部防抖自动保存定时器。 */
  const clearAllAutoSaveTimers = react.useCallback((): void => {
    clearTitleTimer();
    clearBodyTimer();
  }, [clearTitleTimer, clearBodyTimer]);

  /** 追踪进行中的自动保存请求，便于热升级前 flush 完整等待落库。 */
  const trackInFlightSave = react.useCallback((savePromise: Promise<boolean>): Promise<boolean> => {
    inFlightPromisesRef.current.add(savePromise);
    setInFlightFieldSaves(inFlightPromisesRef.current.size);
    return savePromise.finally(() => {
      inFlightPromisesRef.current.delete(savePromise);
      setInFlightFieldSaves(inFlightPromisesRef.current.size);
    });
  }, []);

  /** 收集指定任务当前尚未落盘的标题/正文增量补丁。 */
  const buildPendingDirtyPatch = react.useCallback(
    (
      baseTask: types.TaskRecord,
    ): {
      readonly hasFields: boolean;          /** 是否存在待保存字段 */
      readonly patch: types.UpdateTaskInput; /** 合并后的增量更新载荷 */
      readonly includesTitle: boolean;      /** 是否包含标题变更 */
      readonly includesBody: boolean;       /** 是否包含正文变更 */
      readonly cleanTitle: string;          /** 清理后标题快照 */
      readonly bodySnapshot: string;        /** 正文快照 */
    } => {
      let nextTitle: string | undefined;
      let nextBody: string | undefined;
      const cleanTitle = titleDraftRef.current.trim();
      const bodySnapshot = bodyDraftRef.current;

      if (titleDirtyRef.current && cleanTitle.length > 0 && cleanTitle !== baseTask.title) {
        if (inFlightTitleRef.current?.taskId !== baseTask.id || inFlightTitleRef.current.value !== cleanTitle) {
          nextTitle = cleanTitle;
        }
      }
      if (bodyDirtyRef.current && bodySnapshot !== baseTask.description) {
        if (inFlightBodyRef.current?.taskId !== baseTask.id || inFlightBodyRef.current.value !== bodySnapshot) {
          nextBody = bodySnapshot;
        }
      }

      const includesTitle = nextTitle !== undefined;
      const includesBody = nextBody !== undefined;
      return {
        hasFields: includesTitle || includesBody,
        patch: {
          title: nextTitle,
          description: nextBody,
        },
        includesTitle,
        includesBody,
        cleanTitle,
        bodySnapshot,
      };
    },
    [],
  );

  /** 提交任务标题变更（支持失焦、回车与停手 3 秒自动保存）。 */
  const commitTitleChange = react.useCallback(
    (options?: { readonly silent?: boolean }): Promise<boolean> => {
      clearTitleTimer();
      const targetTask = prevTaskRecordRef.current;
      if (targetTask === undefined) return Promise.resolve(true);

      const cleanTitle = titleDraftRef.current.trim();
      if (cleanTitle.length === 0) {
        titleDraftRef.current = targetTask.title;
        titleDirtyRef.current = false;
        setTitleDraft(targetTask.title);
        setTitleDirty(false);
        return Promise.resolve(true);
      }
      if (cleanTitle === targetTask.title) {
        titleDirtyRef.current = false;
        setTitleDirty(false);
        return Promise.resolve(true);
      }
      const targetTaskId = targetTask.id;
      if (inFlightTitleRef.current?.taskId === targetTaskId && inFlightTitleRef.current.value === cleanTitle) {
        return Promise.resolve(true);
      }

      inFlightTitleRef.current = { taskId: targetTaskId, value: cleanTitle };
      const runPatch = async (): Promise<boolean> => {
        try {
          await onPatchTaskRef.current(targetTaskId, { title: cleanTitle }, { silentError: options?.silent === true });
          if (prevTaskRecordRef.current?.id === targetTaskId && titleDraftRef.current.trim() === cleanTitle) {
            titleDirtyRef.current = false;
            setTitleDirty(false);
          }
          return true;
        } catch {
          return false;
        } finally {
          if (inFlightTitleRef.current?.taskId === targetTaskId && inFlightTitleRef.current.value === cleanTitle) {
            inFlightTitleRef.current = undefined;
          }
        }
      };
      return trackInFlightSave(runPatch());
    },
    [clearTitleTimer, trackInFlightSave],
  );

  /** 提交任务正文至 description（手动保存弹 toast，自动保存更新轻量头部状态徽标且失败保留脏态）。 */
  const commitBodyChange = react.useCallback(
    (markdownText: string, options?: { readonly silent?: boolean }): Promise<boolean> => {
      clearBodyTimer();
      const targetTask = prevTaskRecordRef.current;
      if (targetTask === undefined) return Promise.resolve(true);

      const isSilent = options?.silent === true;
      if (isSilent && !bodyDirtyRef.current) return Promise.resolve(true);

      const targetTaskId = targetTask.id;
      if (markdownText === targetTask.description) {
        bodyDirtyRef.current = false;
        setBodyDirty(false);
        setBodySaveError(undefined);
        if (!isSilent) {
          void message.success('任务正文已保存');
        }
        return Promise.resolve(true);
      }
      if (inFlightBodyRef.current?.taskId === targetTaskId && inFlightBodyRef.current.value === markdownText) {
        return Promise.resolve(true);
      }

      inFlightBodyRef.current = { taskId: targetTaskId, value: markdownText };
      setBodySaveStatus('saving');
      setBodySaveError(undefined);
      const runPatch = async (): Promise<boolean> => {
        try {
          await onPatchTaskRef.current(targetTaskId, { description: markdownText }, { silentError: isSilent });
          if (prevTaskRecordRef.current?.id === targetTaskId) {
            if (bodyDraftRef.current === markdownText) {
              bodyDirtyRef.current = false;
              setBodyDirty(false);
              setBodySaveError(undefined);
              setBodySavedAt(Date.now());
              setBodySaveStatus('saved');
            }
            if (bodyDraftRef.current !== markdownText) {
              setBodySaveStatus('editing');
            }
          }
          if (!isSilent) {
            void message.success('任务正文已保存');
          }
          return true;
        } catch (err: unknown) {
          if (prevTaskRecordRef.current?.id === targetTaskId) {
            bodyDirtyRef.current = true;
            setBodyDirty(true);
            setBodySaveStatus('error');
            setBodySaveError(formatTaskActionError(err));
          }
          return false;
        } finally {
          if (inFlightBodyRef.current?.taskId === targetTaskId && inFlightBodyRef.current.value === markdownText) {
            inFlightBodyRef.current = undefined;
          }
        }
      };
      return trackInFlightSave(runPatch());
    },
    [clearBodyTimer, message, trackInFlightSave],
  );

  /** 主动立即落盘当前任务所有未保存字段并将未发跟帖草稿写入 localStorage。 */
  const flushCurrentTaskAndDrafts = react.useCallback(async (): Promise<boolean> => {
    clearAllAutoSaveTimers();
    replyComposerRef.current?.flushDraft();

    let flushSucceeded = true;
    const currentTask = prevTaskRecordRef.current;
    if (currentTask !== undefined) {
      const pending = buildPendingDirtyPatch(currentTask);
      if (pending.hasFields) {
        const targetTaskId = currentTask.id;
        if (pending.includesTitle) {
          inFlightTitleRef.current = { taskId: targetTaskId, value: pending.cleanTitle };
        }
        if (pending.includesBody) {
          inFlightBodyRef.current = { taskId: targetTaskId, value: pending.bodySnapshot };
          setBodySaveStatus('saving');
          setBodySaveError(undefined);
        }

        const runFlush = async (): Promise<boolean> => {
          try {
            await onPatchTaskRef.current(targetTaskId, pending.patch, { silentError: false });
            if (prevTaskRecordRef.current?.id === targetTaskId) {
              if (pending.includesTitle && titleDraftRef.current.trim() === pending.cleanTitle) {
                titleDirtyRef.current = false;
                setTitleDirty(false);
              }
              if (pending.includesBody && bodyDraftRef.current === pending.bodySnapshot) {
                bodyDirtyRef.current = false;
                setBodyDirty(false);
                setBodySaveError(undefined);
                setBodySavedAt(Date.now());
                setBodySaveStatus('saved');
              }
            }
            return true;
          } catch (err: unknown) {
            if (prevTaskRecordRef.current?.id === targetTaskId && pending.includesBody) {
              bodyDirtyRef.current = true;
              setBodyDirty(true);
              setBodySaveStatus('error');
              setBodySaveError(formatTaskActionError(err));
            }
            return false;
          } finally {
            if (
              pending.includesTitle
              && inFlightTitleRef.current?.taskId === targetTaskId
              && inFlightTitleRef.current.value === pending.cleanTitle
            ) {
              inFlightTitleRef.current = undefined;
            }
            if (
              pending.includesBody
              && inFlightBodyRef.current?.taskId === targetTaskId
              && inFlightBodyRef.current.value === pending.bodySnapshot
            ) {
              inFlightBodyRef.current = undefined;
            }
          }
        };
        const currentResult = await trackInFlightSave(runFlush());
        if (!currentResult) {
          flushSucceeded = false;
        }
      }
    }

    const remainingPromises = [...inFlightPromisesRef.current];
    if (remainingPromises.length > 0) {
      const results = await Promise.all(remainingPromises);
      if (results.some((ok) => !ok)) {
        flushSucceeded = false;
      }
    }
    return flushSucceeded;
  }, [buildPendingDirtyPatch, clearAllAutoSaveTimers, trackInFlightSave]);

  react.useEffect(() => {
    const refObj = props.flushSaveRef;
    if (refObj === undefined) return;

    refObj.current = flushCurrentTaskAndDrafts;
    return () => {
      if (refObj.current === flushCurrentTaskAndDrafts) {
        refObj.current = null;
      }
    };
  }, [props.flushSaveRef, flushCurrentTaskAndDrafts]);

  react.useEffect(() => {
    const isDirtyNow =
      taskRecord !== undefined
      && (titleDirty || bodyDirty || bodySaveStatus === 'saving' || inFlightFieldSaves > 0);
    onDirtyStateChangeRef.current?.(isDirtyNow);
  }, [taskRecord, titleDirty, bodyDirty, bodySaveStatus, inFlightFieldSaves]);

  //M 切换任务 ID 或服务端返回新 updatedAt 时：先立即 flush 旧任务脏改动，再无冲突同步新任务缓冲区。
  react.useEffect(() => {
    const prevTask = prevTaskRecordRef.current;
    const switchedTask = prevTask !== undefined && (taskRecord === undefined || prevTask.id !== taskRecord.id);

    if (switchedTask) {
      clearAllAutoSaveTimers();
      const oldTaskId = prevTask.id;
      const pendingOld = buildPendingDirtyPatch(prevTask);
      if (pendingOld.hasFields) {
        void onPatchTaskRef.current(oldTaskId, pendingOld.patch).catch(() => undefined);
      }

      prevTaskRecordRef.current = taskRecord;
      lastSyncedUpdatedAtRef.current = taskRecord?.updatedAt;
      const nextTitle = taskRecord?.title ?? '';
      const nextBody = taskRecord?.description ?? '';
      titleDraftRef.current = nextTitle;
      bodyDraftRef.current = nextBody;
      titleDirtyRef.current = false;
      bodyDirtyRef.current = false;
      setTitleDraft(nextTitle);
      setBodyDraft(nextBody);
      setTitleDirty(false);
      setBodyDirty(false);
      setBodySaveStatus('idle');
      setBodySavedAt(undefined);
      setBodySaveError(undefined);
      setNewTagInput('');
      if (taskRecord !== undefined) {
        setBodySyncNonce((prev) => prev + 1);
      }
      return;
    }

    if (taskRecord === undefined) {
      prevTaskRecordRef.current = undefined;
      lastSyncedUpdatedAtRef.current = undefined;
      return;
    }

    if (prevTask === undefined) {
      prevTaskRecordRef.current = taskRecord;
      lastSyncedUpdatedAtRef.current = taskRecord.updatedAt;
      titleDraftRef.current = taskRecord.title;
      bodyDraftRef.current = taskRecord.description;
      titleDirtyRef.current = false;
      bodyDirtyRef.current = false;
      setTitleDraft(taskRecord.title);
      setBodyDraft(taskRecord.description);
      setTitleDirty(false);
      setBodyDirty(false);
      setBodySaveStatus('idle');
      setBodySavedAt(undefined);
      setBodySaveError(undefined);
      setBodySyncNonce((prev) => prev + 1);
      return;
    }

    prevTaskRecordRef.current = taskRecord;
    if (lastSyncedUpdatedAtRef.current === taskRecord.updatedAt) return;

    lastSyncedUpdatedAtRef.current = taskRecord.updatedAt;
    if (!titleDirtyRef.current && titleDraftRef.current !== taskRecord.title) {
      titleDraftRef.current = taskRecord.title;
      setTitleDraft(taskRecord.title);
    }
    if (!bodyDirtyRef.current && bodyDraftRef.current !== taskRecord.description) {
      bodyDraftRef.current = taskRecord.description;
      setBodyDraft(taskRecord.description);
      setBodySyncNonce((prev) => prev + 1);
    }
  }, [taskRecord, buildPendingDirtyPatch, clearAllAutoSaveTimers]);

  react.useEffect(() => {
    return () => {
      clearAllAutoSaveTimers();
      replyComposerRef.current?.flushDraft();
      const lastTask = prevTaskRecordRef.current;
      if (lastTask !== undefined) {
        const pendingOld = buildPendingDirtyPatch(lastTask);
        if (pendingOld.hasFields) {
          void onPatchTaskRef.current(lastTask.id, pendingOld.patch).catch(() => undefined);
        }
      }
      onDirtyStateChangeRef.current?.(false);
    };
  }, [buildPendingDirtyPatch, clearAllAutoSaveTimers]);

  if (taskRecord === undefined) {
    return (
      <div className="jb-tasks-detail-empty">
        <antd.Empty
          image={antd.Empty.PRESENTED_IMAGE_SIMPLE}
          description="选择一条任务开始阅读与编辑，或在中间清单顶部回车快速创建"
        />
      </div>
    );
  }

  const replies = api.parseTaskReplies(taskRecord.meta);
  const freeTags = taskRecord.tags.filter((tag) => !isEnumPrefixedTag(tag, props.enumTagGroups));

  /** 处理任务标题输入变更并重置 3 秒停手自动保存定时器。 */
  const handleTitleDraftChange = (nextValue: string): void => {
    titleDraftRef.current = nextValue;
    setTitleDraft(nextValue);
    clearTitleTimer();
    const cleanNext = nextValue.trim();
    const isDirtyNow = cleanNext.length > 0 && cleanNext !== taskRecord.title;
    titleDirtyRef.current = isDirtyNow;
    setTitleDirty(isDirtyNow);
    if (!isDirtyNow) return;

    titleTimerRef.current = window.setTimeout(() => {
      titleTimerRef.current = undefined;
      void commitTitleChange({ silent: true });
    }, AUTO_SAVE_IDLE_MS);
  };

  /** 处理 Tiptap 正文变更并重置 3 秒停手自动保存定时器。 */
  const handleBodyDraftChange = (nextMd: string): void => {
    bodyDraftRef.current = nextMd;
    setBodyDraft(nextMd);
    clearBodyTimer();
    const isDirtyNow = nextMd !== taskRecord.description;
    bodyDirtyRef.current = isDirtyNow;
    setBodyDirty(isDirtyNow);
    if (!isDirtyNow) {
      setBodySaveError(undefined);
      setBodySaveStatus('idle');
      return;
    }

    setBodySaveError(undefined);
    setBodySaveStatus('editing');
    bodyTimerRef.current = window.setTimeout(() => {
      bodyTimerRef.current = undefined;
      void commitBodyChange(bodyDraftRef.current, { silent: true });
    }, AUTO_SAVE_IDLE_MS);
  };

  /** 手动保存正文。 */
  const handleSaveDescription = (markdownText: string): Promise<boolean> => {
    return commitBodyChange(markdownText, { silent: false });
  };

  /** 选择枚举属性组新值或清除值（更新 `#属性.值` 并双向同步底层字段）。 */
  const handleSelectEnumValue = async (groupName: string, nextValue: string | undefined): Promise<void> => {
    const patch = api.buildEnumTagPatch({
      task: taskRecord,
      groupName,
      nextValue,
    });
    await props.onPatchTask(taskRecord.id, patch);
  };

  /** 添加一个自由标签（支持输入带 # 自动剥离去重）。 */
  const handleAddTag = async (): Promise<void> => {
    const cleanTag = api.normalizeTagLabel(newTagInput);
    if (cleanTag.length === 0) return;

    setNewTagInput('');
    const nextTags = api.normalizeTagList([...taskRecord.tags, cleanTag]);
    if (nextTags.length === taskRecord.tags.length) return;

    await props.onPatchTask(taskRecord.id, { tags: nextTags });
  };

  /** 移除指定自由标签。 */
  const handleRemoveTag = async (targetTag: string): Promise<void> => {
    const nextTags = taskRecord.tags.filter((tag) => tag !== targetTag);
    await props.onPatchTask(taskRecord.id, { tags: nextTags });
  };

  /** 调用服务端单事务原子追加接口 POST ./api/tasks/:id/replies 写入跟帖。 */
  const handleAppendReply = async (replyMarkdown: string): Promise<boolean> => {
    const cleanContent = replyMarkdown.trim();
    if (cleanContent.length === 0 || sendingReply) return false;

    setSendingReply(true);
    try {
      const appendRes = await api.appendTaskReply({
        taskId: taskRecord.id,
        author: replyIdentity.author.trim() || '管理员',
        role: replyIdentity.role,
        content: cleanContent,
      });
      props.onTaskReplaced(appendRes.task);
      window.requestAnimationFrame(() => {
        repliesVirtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
      });
      return true;
    } catch (err: unknown) {
      void message.error(`追加回复失败：${formatTaskActionError(err)}`);
      return false;
    } finally {
      setSendingReply(false);
    }
  };

  const identityPresets: Array<{
    readonly value: string;           /** 选项键值 */
    readonly label: string;           /** 显示文案 */
    readonly role: types.TaskReplyRole; /** 角色分类 */
  }> = [
    { value: 'boss:管理员', label: '👑 管理员', role: 'boss' },
    { value: 'human:人工协同', label: '👤 人工协同', role: 'human' },
  ];
  for (const botItem of props.botList) {
    identityPresets.push({
      value: `bot:${botItem.name}`,
      label: `🤖 ${botItem.name}`,
      role: 'bot',
    });
  }
  const currentIdentityKey = `${replyIdentity.role}:${replyIdentity.author}`;
  if (!identityPresets.some((p) => p.value === currentIdentityKey)) {
    identityPresets.unshift({
      value: currentIdentityKey,
      label: replyIdentity.author,
      role: replyIdentity.role,
    });
  }

  let bodyToggleLabel = '展开';
  if (bodyExpanded) {
    bodyToggleLabel = '收起';
  }

  const isDone = taskRecord.status === 'done';
  let doneSwitchLabel = '标记完成';
  let doneBtnType: 'primary' | 'default' = 'default';
  if (isDone) {
    doneSwitchLabel = '已完成';
    doneBtnType = 'primary';
  }

  const moreMenuContent = (
    <div className="jb-task-mobile-more">
      <div className="jb-task-mobile-more__row">
        <span>
          <antdIcons.PushpinOutlined /> 常驻置顶
        </span>
        <antd.Switch
          size="small"
          checked={taskRecord.pinnedEntry === true}
          disabled={props.savingTask}
          onChange={(checked) => void props.onPatchTask(taskRecord.id, { pinnedEntry: checked })}
        />
      </div>
      <div className="jb-task-mobile-more__row">
        <span>
          <antdIcons.LockOutlined /> 仅人工硬锁
        </span>
        <antd.Switch
          size="small"
          checked={taskRecord.humanOnly}
          disabled={props.savingTask}
          onChange={(checked) => {
            if (checked) {
              void props.onPatchTask(taskRecord.id, {
                humanOnly: true,
                executor: 'human',
                patrol: 'none',
              });
              return;
            }
            void props.onPatchTask(taskRecord.id, { humanOnly: false });
          }}
        />
      </div>
      <div className="jb-task-mobile-more__row">
        <span className="jb-mono-chip" title={taskRecord.id}>
          {taskRecord.id}
        </span>
        <antd.Popconfirm
          title="确定永久删除此任务？"
          okText="删除"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          onConfirm={() => void props.onDeleteTask(taskRecord.id)}
        >
          <antd.Button size="small" danger icon={<antdIcons.DeleteOutlined />}>
            删除任务
          </antd.Button>
        </antd.Popconfirm>
      </div>
    </div>
  );

  return (
    <div className="jb-task-detail">
      {/* 手机端全屏详情顶部固定返回栏 */}
      {props.isCompactViewport && (
        <div className="jb-task-mobile-bar">
          <antd.Button
            size="small"
            className="jb-task-mobile-bar__back"
            icon={<antdIcons.ArrowLeftOutlined />}
            onClick={props.onBackToList}
          >
            返回清单
          </antd.Button>
          <antd.Button
            size="small"
            type={doneBtnType}
            icon={<antdIcons.CheckOutlined />}
            onClick={() => {
              let nextStatusVal = '已完成';
              if (isDone) {
                nextStatusVal = '待办';
              }
              void handleSelectEnumValue('状态', nextStatusVal);
            }}
          >
            {doneSwitchLabel}
          </antd.Button>
          <antd.Popover trigger="click" placement="bottomRight" title="任务操作" content={moreMenuContent}>
            <antd.Button size="small" icon={<antdIcons.MoreOutlined />} aria-label="更多任务操作" />
          </antd.Popover>
        </div>
      )}

      <div className="jb-task-top-scroll">
        {/* 极致清爽头部：1 行标题 + 更多操作 + 1 行自定义枚举下拉标签与自由标签 */}
        <div className="jb-task-detail__header jb-task-detail__header--minimal">
          <div className="jb-task-detail__title-row">
            <antd.Input
              className="jb-task-detail__title-input"
              autoComplete="off"
              name="jb-task-detail-title"
              value={titleDraft}
              placeholder="输入任务标题…"
              onChange={(ev) => handleTitleDraftChange(ev.target.value)}
              onBlur={() => void commitTitleChange()}
              onPressEnter={() => void commitTitleChange()}
            />
            {!props.isCompactViewport && (
              <antd.Popover trigger="click" placement="bottomRight" title="任务操作" content={moreMenuContent}>
                <antd.Button
                  size="small"
                  type="text"
                  icon={<antdIcons.MoreOutlined />}
                  aria-label="更多任务操作（置顶 / 删除）"
                />
              </antd.Popover>
            )}
          </div>

          {/* 1 行轻巧属性标签栏：自定义枚举下拉胶囊（#属性.值）+ 自由 #标签 + 行内快加 */}
          <div className="jb-task-enum-bar" data-tour="tasks-enum-bar" aria-label="任务属性与标签栏">
            {props.enumTagGroups.map((group) => {
              const currentValue = api.getEnumTagValue(taskRecord, group.name);
              const menuItems: NonNullable<antd.MenuProps['items']> = group.options.map((optVal) => ({
                key: `opt:${optVal}`,
                label: (
                  <span className="jb-enum-menu-item">
                    <span>{optVal}</span>
                    {currentValue === optVal && <antdIcons.CheckOutlined className="jb-enum-menu-item__check" />}
                  </span>
                ),
                onClick: () => void handleSelectEnumValue(group.name, optVal),
              }));
              if (currentValue !== undefined) {
                menuItems.push({ type: 'divider' });
                menuItems.push({
                  key: 'clear',
                  danger: true,
                  label: `清除「${group.name}」`,
                  onClick: () => void handleSelectEnumValue(group.name, undefined),
                });
              }

              let pillTooltip = `设置 #${group.name}`;
              if (currentValue !== undefined) {
                pillTooltip = `#${group.name}.${currentValue}`;
              }

              return (
                <antd.Dropdown key={group.id} trigger={['click']} menu={{ items: menuItems }}>
                  <button
                    type="button"
                    className="jb-enum-pill"
                    data-set={currentValue !== undefined}
                    data-color={group.color ?? 'blue'}
                    title={pillTooltip}
                  >
                    {currentValue !== undefined && (
                      <>
                        <span className="jb-enum-pill__group">{group.name}</span>
                        <span className="jb-enum-pill__dot">·</span>
                        <span className="jb-enum-pill__val">{currentValue}</span>
                      </>
                    )}
                    {currentValue === undefined && (
                      <span className="jb-enum-pill__placeholder">+ {group.name}</span>
                    )}
                    <antdIcons.DownOutlined className="jb-enum-pill__caret" />
                  </button>
                </antd.Dropdown>
              );
            })}

            <antd.Tooltip title="管理自定义枚举属性组">
              <button
                type="button"
                className="jb-enum-settings-btn"
                data-tour="tasks-enum-settings"
                aria-label="管理枚举属性组"
                onClick={props.onOpenEnumSettings}
              >
                <antdIcons.SettingOutlined />
              </button>
            </antd.Tooltip>

            <span className="jb-free-tags-group" data-tour="tasks-free-tags">
              {freeTags.map((tagName) => (
                <span key={tagName} className="jb-free-tag-pill">
                  <button
                    type="button"
                    className="jb-free-tag-pill__label"
                    title={`点击加入 #${tagName} 搜索筛选`}
                    onClick={() => props.onQuickFilterTag(tagName)}
                  >
                    #{tagName}
                  </button>
                  <button
                    type="button"
                    className="jb-free-tag-pill__del"
                    aria-label={`移除标签 ${tagName}`}
                    onClick={() => void handleRemoveTag(tagName)}
                  >
                    ×
                  </button>
                </span>
              ))}

              <input
                type="text"
                className="jb-inline-tag-input"
                autoComplete="off"
                name="jb-task-add-tag"
                value={newTagInput}
                placeholder="+ #标签"
                onChange={(ev) => setNewTagInput(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void handleAddTag();
                  }
                }}
              />
            </span>
          </div>
        </div>

        {/* 上半部：宽敞 Tiptap 富文本正文（3 秒停手自动保存） */}
        <div className="jb-task-body-section" data-tour="tasks-autosave-body">
          <div className="jb-task-section-head">
            <span className="jb-task-section-title">
              <antdIcons.FileTextOutlined /> 正文 (Markdown)
              {bodySaveStatus === 'editing' && (
                <span className="jb-autosave-badge jb-autosave-badge--editing">3 秒自动保存</span>
              )}
              {bodySaveStatus === 'saving' && (
                <span className="jb-autosave-badge jb-autosave-badge--saving">
                  <antdIcons.SyncOutlined spin /> 保存中…
                </span>
              )}
              {bodySaveStatus === 'saved' && bodySavedAt !== undefined && (
                <span className="jb-autosave-badge jb-autosave-badge--saved">
                  <antdIcons.CheckCircleOutlined /> 已自动保存 {sharedUi.formatClockTime(bodySavedAt)}
                </span>
              )}
              {bodySaveStatus === 'error' && (
                <antd.Tooltip title={bodySaveError ?? '网络异常，内容仍保留在编辑器中'}>
                  <span className="jb-autosave-badge jb-autosave-badge--error">
                    <antdIcons.ExclamationCircleOutlined /> 保存失败
                  </span>
                </antd.Tooltip>
              )}
            </span>
            <span className="jb-task-section-actions">
              {bodyDirty && (
                <antd.Button
                  size="small"
                  type="primary"
                  icon={<antdIcons.SaveOutlined />}
                  loading={bodySaveStatus === 'saving' || props.savingTask}
                  onClick={() => void handleSaveDescription(bodyDraft)}
                >
                  保存
                </antd.Button>
              )}
              <antd.Button size="small" type="text" onClick={() => setBodyExpanded((prev) => !prev)}>
                {bodyToggleLabel}
              </antd.Button>
            </span>
          </div>

          {bodyExpanded && (
            <tiptapComposer.TiptapComposer
              syncKey={`${taskRecord.id}:${String(bodySyncNonce)}`}
              initialContent={taskRecord.description}
              placeholder="输入任务背景、链接、方案或验收标准（支持 Markdown，停手 3 秒自动保存，Ctrl/Cmd+Enter 立即保存）…"
              sending={false}
              submitLabel="保存正文"
              hintText="Markdown 正文 · 停手 3 秒自动保存 · Ctrl/Cmd+Enter 立即保存"
              submitDisabled={!bodyDirty || bodySaveStatus === 'saving'}
              allowEmptySubmit={true}
              clearOnSubmit={false}
              submitOnEnter={false}
              compact={true}
              onChangeMarkdown={handleBodyDraftChange}
              onSend={handleSaveDescription}
            />
          )}
        </div>
      </div>

      {/* 下半部：原子接力协同跟帖回复区（react-virtuoso + 3 秒草稿暂存） */}
      <div className="jb-task-replies-section" data-tour="tasks-atomic-replies">
        <div className="jb-task-section-head">
          <span className="jb-task-section-title">
            <antdIcons.CommentOutlined /> 协同跟帖 ({String(replies.length)})
          </span>
          <span className="jb-task-replies-hint">原子追加 · 并发零覆写</span>
        </div>

        <div className="jb-task-replies-list">
          {replies.length === 0 && (
            <div className="jb-task-replies-empty">暂无跟帖，可在下方接力回复进展或批示</div>
          )}

          {replies.length > 0 && (
            <virtuoso.Virtuoso
              key={`replies-${taskRecord.id}`}
              ref={repliesVirtuosoRef}
              className="jb-virtuoso-list"
              data={replies}
              computeItemKey={(_index, replyItem) => replyItem.id}
              initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
              increaseViewportBy={400}
              itemContent={(_index, replyItem) => {
                const roleMeta = REPLY_ROLE_META[replyItem.role] ?? REPLY_ROLE_META.human;
                return (
                  <div className="jb-reply-vrow">
                    <article className="jb-reply-card">
                      <div className="jb-reply-card__head">
                        <span className="jb-reply-card__author">
                          <strong>{replyItem.author}</strong>
                          <antd.Tag color={roleMeta.color} style={{ marginInlineEnd: 0 }}>
                            {roleMeta.label}
                          </antd.Tag>
                        </span>
                        <span
                          className="jb-reply-card__time"
                          title={sharedUi.formatFullDateTime(replyItem.createdAt)}
                        >
                          {sharedUi.formatCompactTime(replyItem.createdAt)}
                        </span>
                      </div>
                      <sharedUi.MarkdownContent markdownText={replyItem.content} />
                    </article>
                  </div>
                );
              }}
            />
          )}
        </div>

        <div className="jb-task-reply-composer">
          <tiptapComposer.TiptapComposer
            composerRef={replyComposerRef}
            draftKey={`task-reply:${taskRecord.id}`}
            draftIdleMs={AUTO_SAVE_IDLE_MS}
            placeholder={`以「${replyIdentity.author}」身份追加跟帖（Enter 提交，Shift+Enter 换行）…`}
            sending={sendingReply}
            submitLabel="追加回复"
            hintText="Enter 追加回复 · 停手 3 秒自动暂存草稿"
            clearOnSubmit={true}
            submitOnEnter={true}
            compact={true}
            extraFooterLeft={
              <antd.Select
                size="small"
                value={currentIdentityKey}
                style={{ width: 136 }}
                aria-label="选择跟帖发布身份"
                options={identityPresets.map((p) => ({ value: p.value, label: p.label }))}
                onChange={(selectedKey) => {
                  const colonIdx = selectedKey.indexOf(':');
                  if (colonIdx <= 0) return;

                  const rawRole = selectedKey.slice(0, colonIdx);
                  const authorName = selectedKey.slice(colonIdx + 1);
                  let nextRole: types.TaskReplyRole = 'human';
                  if (rawRole === 'boss' || rawRole === 'bot' || rawRole === 'human') {
                    nextRole = rawRole;
                  }
                  const nextIdentity: types.TaskReplyIdentity = { author: authorName, role: nextRole };
                  setReplyIdentity(nextIdentity);
                  api.saveTaskReplyIdentity(nextIdentity);
                }}
              />
            }
            onSend={handleAppendReply}
          />
        </div>
      </div>
    </div>
  );
}

//=== 6. TasksView 主聚合视图 ===

/**
 * 提取单行任务右侧最多 1~2 个最关键的极简短徽标（高优 P0/P1 + 核心状态或中控简标）。
 * @param taskItem 任务记录。
 * @returns 极简短徽标配置。
 */
function buildCompactRowBadges(taskItem: types.TaskRecord): {
  readonly priorityCode: 'P0' | 'P1' | undefined;    /** 仅高优 P0/P1 显示紧凑徽标 */
  readonly contextLabel: string | undefined;         /** 最多 1 个简短状态或中控标识 */
  readonly contextTone: 'warn' | 'info' | 'accent';  /** 简标视觉色调 */
} {
  const prioVal = api.getEnumTagValue(taskItem, '优先级')?.toUpperCase();
  let priorityCode: 'P0' | 'P1' | undefined;
  if (prioVal === 'P0') {
    priorityCode = 'P0';
  }
  if (prioVal === 'P1') {
    priorityCode = 'P1';
  }

  const statusVal = api.getEnumTagValue(taskItem, '状态');
  if (statusVal === '待拍板' || statusVal === '阻塞') {
    return { priorityCode, contextLabel: statusVal, contextTone: 'warn' };
  }
  if (statusVal === '进行中') return { priorityCode, contextLabel: '进行中', contextTone: 'accent' };

  const agentVal = api.getEnumTagValue(taskItem, '中控');
  if (agentVal !== undefined && agentVal.length > 0) {
    return { priorityCode, contextLabel: agentVal, contextTone: 'info' };
  }
  return { priorityCode, contextLabel: undefined, contextTone: 'info' };
}

/**
 * JimuBots 极致清爽版任务清单（Tasks）主界面模式视图。
 * @param props 组件属性。
 * @returns 任务清单完整聚合视图。
 */
export function TasksView(props: TasksViewProps): react.JSX.Element {
  const { message } = antd.App.useApp();

  const [tasks, setTasks] = react.useState<types.TaskRecord[]>([]);
  const [tasksAvailable, setTasksAvailable] = react.useState<boolean>(true);
  const [loadingTasks, setLoadingTasks] = react.useState<boolean>(false);
  const [savingTask, setSavingTask] = react.useState<boolean>(false);
  const [loadError, setLoadError] = react.useState<string | undefined>(undefined);

  const [activeScope, setActiveScope] = react.useState<types.BuiltinTaskScope>('all');
  const [filterViews, setFilterViews] = react.useState<types.SavedTaskFilterView[]>(() =>
    api.loadSavedTaskFilterViews(),
  );
  const [activeViewId, setActiveViewId] = react.useState<string | undefined>(undefined);
  const [enumTagGroups, setEnumTagGroups] = react.useState<types.EnumTagGroupDef[]>(() =>
    api.loadEnumTagGroups(),
  );
  const [selectedSearchTags, setSelectedSearchTags] = react.useState<string[]>([]);
  const [searchInputText, setSearchInputText] = react.useState<string>('');
  const [quickAddText, setQuickAddText] = react.useState<string>('');
  const [creatingQuickTask, setCreatingQuickTask] = react.useState<boolean>(false);
  const [selectedTaskId, setSelectedTaskId] = react.useState<string | undefined>(undefined);

  const [paneWidths, setPaneWidths] = react.useState<types.TasksPaneWidths>(() => api.loadTasksPaneWidths());
  const [draggingDivider, setDraggingDivider] = react.useState<'left' | 'middle' | undefined>(undefined);

  const [filterModalOpen, setFilterModalOpen] = react.useState<boolean>(false);
  const [editingFilterView, setEditingFilterView] = react.useState<types.SavedTaskFilterView | undefined>(undefined);
  const [enumModalOpen, setEnumModalOpen] = react.useState<boolean>(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = react.useState<boolean>(false);
  const [mobileDetailOpen, setMobileDetailOpen] = react.useState<boolean>(false);
  const [exportingSnapshot, setExportingSnapshot] = react.useState<boolean>(false);

  const savingCountRef = react.useRef<number>(0);
  const detailFlushSaveRef = react.useRef<FlushTasksSaveFn | null>(null);
  const handledGuideSeqRef = react.useRef<number>(0);
  const localPrefsMutationRef = react.useRef<number>(0);
  const quickAddInputRef = react.useRef<HTMLInputElement | null>(null);
  const dragCleanupRef = react.useRef<(() => void) | undefined>(undefined);
  const latestPaneWidthsRef = react.useRef<types.TasksPaneWidths>(paneWidths);

  latestPaneWidthsRef.current = paneWidths;

  react.useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  //M 将子面板立即保存句柄透传给顶层 Main.tsx（未挂载详情面板时安全返回 true）。
  react.useEffect(() => {
    const outerFlushRef = props.flushSaveRef;
    if (outerFlushRef === undefined) return;

    const flushWrapper: FlushTasksSaveFn = async (): Promise<boolean> => {
      if (detailFlushSaveRef.current !== null) return detailFlushSaveRef.current();

      return true;
    };
    outerFlushRef.current = flushWrapper;
    return () => {
      if (outerFlushRef.current === flushWrapper) {
        outerFlushRef.current = null;
      }
    };
  }, [props.flushSaveRef]);

  /** 从主服务 GET ./api/tasks 拉取任务全集。 */
  const refreshTasks = react.useCallback(async (abortSignal?: AbortSignal): Promise<void> => {
    setLoadingTasks(true);
    setLoadError(undefined);
    try {
      const result = await api.fetchTasks({ signal: abortSignal });
      if (abortSignal?.aborted === true) return;

      setTasksAvailable(result.available);
      setTasks([...result.tasks]);
      setSelectedTaskId((prevId) => {
        if (prevId !== undefined && result.tasks.some((t) => t.id === prevId)) return prevId;

        return result.tasks[0]?.id;
      });
    } catch (caughtError: unknown) {
      if (abortSignal?.aborted === true) return;
      if (caughtError instanceof DOMException && caughtError.name === 'AbortError') return;

      setLoadError(sharedUi.getReadableError(caughtError));
    } finally {
      if (abortSignal?.aborted !== true) {
        setLoadingTasks(false);
      }
    }
  }, []);

  //M 每次切入任务模式或完成重新登录时自动同步最新服务端任务数据与跨设备偏好配置。
  react.useEffect(() => {
    if (!props.active) return;

    const controller = new AbortController();
    void refreshTasks(controller.signal);

    const mutationBefore = localPrefsMutationRef.current;
    void api.fetchUserPreferences(controller.signal).then((prefRes) => {
      if (controller.signal.aborted || prefRes === undefined) return;
      if (localPrefsMutationRef.current !== mutationBefore) return;

      const remoteViews = api.normalizeTaskFilterViewsArray(prefRes.preferences.taskFilterViews);
      if (remoteViews !== undefined) {
        setFilterViews(remoteViews);
        api.saveTaskFilterViews(remoteViews);
      }
      const remoteGroups = api.normalizeEnumTagGroupsArray(prefRes.preferences.enumTagGroups);
      if (remoteGroups !== undefined) {
        setEnumTagGroups(remoteGroups);
        api.saveEnumTagGroups(remoteGroups);
      }
    });

    return () => controller.abort();
  }, [props.active, props.refreshNonce, refreshTasks]);

  const tagFrequencies = react.useMemo(
    () => buildTagFrequencyList(tasks, filterViews),
    [tasks, filterViews],
  );

  const allAvailableTags = react.useMemo<string[]>(() => {
    const combined: string[] = [];
    for (const group of enumTagGroups) {
      for (const optVal of group.options) {
        combined.push(`${group.name}.${optVal}`);
      }
    }
    for (const [tagName] of tagFrequencies) {
      combined.push(tagName);
    }
    return api.normalizeTagList(combined);
  }, [enumTagGroups, tagFrequencies]);

  const activeFilterView = filterViews.find((v) => v.id === activeViewId);
  const parsedSearchQuery = react.useMemo(
    () => api.parseTaskSearchInput(searchInputText, selectedSearchTags),
    [searchInputText, selectedSearchTags],
  );

  const filteredTasks = react.useMemo<types.TaskRecord[]>(() => {
    const matched = tasks.filter((taskItem) => {
      if (activeFilterView !== undefined) {
        if (!matchesSavedFilterView(taskItem, activeFilterView)) return false;
      }
      if (activeFilterView === undefined && !matchesBuiltinScope(taskItem, activeScope)) {
        return false;
      }
      return api.matchesTaskSearchQuery(taskItem, parsedSearchQuery);
    });
    return [...matched].sort((leftTask, rightTask) => {
      const leftPinned = leftTask.pinnedEntry === true;
      const rightPinned = rightTask.pinnedEntry === true;
      if (leftPinned && !rightPinned) return -1;
      if (!leftPinned && rightPinned) return 1;

      return 0;
    });
  }, [tasks, activeFilterView, activeScope, parsedSearchQuery]);

  const selectedTask = tasks.find((t) => t.id === selectedTaskId);

  /** 启动桌面端左/中分隔条平滑拖拽调宽，并在松手后持久化到 localStorage。 */
  const handleStartPaneDrag = (targetDivider: 'left' | 'middle', startClientX: number): void => {
    dragCleanupRef.current?.();
    const initialWidths = latestPaneWidthsRef.current;
    setDraggingDivider(targetDivider);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const handlePointerMove = (moveEv: PointerEvent): void => {
      const deltaX = moveEv.clientX - startClientX;
      if (targetDivider === 'left') {
        const nextLeft = Math.min(
          api.TASKS_LEFT_WIDTH_BOUNDS.maxWidth,
          Math.max(api.TASKS_LEFT_WIDTH_BOUNDS.minWidth, Math.round(initialWidths.leftWidth + deltaX)),
        );
        setPaneWidths((prev) => ({ leftWidth: nextLeft, middleWidth: prev.middleWidth }));
        return;
      }
      const nextMiddle = Math.min(
        api.TASKS_MIDDLE_WIDTH_BOUNDS.maxWidth,
        Math.max(api.TASKS_MIDDLE_WIDTH_BOUNDS.minWidth, Math.round(initialWidths.middleWidth + deltaX)),
      );
      setPaneWidths((prev) => ({ leftWidth: prev.leftWidth, middleWidth: nextMiddle }));
    };

    const stopDragging = (): void => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', stopDragging);
      window.removeEventListener('pointercancel', stopDragging);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setDraggingDivider(undefined);
      api.saveTasksPaneWidths(latestPaneWidthsRef.current);
      dragCleanupRef.current = undefined;
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', stopDragging);
    window.addEventListener('pointercancel', stopDragging);
    dragCleanupRef.current = stopDragging;
  };

  /** 点击左侧核心标签或详情标签：切换其进出顶部统一搜索栏胶囊（AND 筛选）。 */
  const handleToggleQuickTag = (tagName: string): void => {
    const normalized = api.normalizeTagLabel(tagName);
    if (normalized.length === 0) return;

    const lowerTarget = normalized.toLowerCase();
    setSelectedSearchTags((prevTags) => {
      if (prevTags.some((item) => item.toLowerCase() === lowerTarget)) {
        return prevTags.filter((item) => item.toLowerCase() !== lowerTarget);
      }
      return api.normalizeTagList([...prevTags, normalized]);
    });
  };

  /** 新建或更新动态标签筛选器并同步持久化到 localStorage 与后端 SQLite 偏好。 */
  const handleSaveFilterView = (savedView: types.SavedTaskFilterView): void => {
    localPrefsMutationRef.current += 1;
    const exists = filterViews.some((item) => item.id === savedView.id);
    let nextViews: types.SavedTaskFilterView[] = [...filterViews, savedView];
    if (exists) {
      nextViews = filterViews.map((item) => {
        if (item.id === savedView.id) return savedView;

        return item;
      });
    }
    setFilterViews(nextViews);
    api.saveTaskFilterViews(nextViews);
    void api.patchUserPreferences({ taskFilterViews: nextViews });
    setActiveViewId(savedView.id);
    setFilterModalOpen(false);
    setEditingFilterView(undefined);
    void message.success(`已保存视图「${savedView.name}」`);
  };

  /** 删除指定动态筛选器并同步持久化到 localStorage 与后端 SQLite 偏好。 */
  const handleDeleteFilterView = (viewId: string): void => {
    localPrefsMutationRef.current += 1;
    const nextViews = filterViews.filter((item) => item.id !== viewId);
    setFilterViews(nextViews);
    api.saveTaskFilterViews(nextViews);
    void api.patchUserPreferences({ taskFilterViews: nextViews });
    if (activeViewId === viewId) {
      setActiveViewId(undefined);
    }
    void message.info('已删除视图');
  };

  /** 中间清单顶部单行回车快速新建任务（支持内联 `#标签`，即时创建并选中）。 */
  const handleQuickAddSubmit = async (): Promise<void> => {
    const cleanInput = quickAddText.trim();
    if (cleanInput.length === 0 || creatingQuickTask) return;

    const extraContextTags: string[] = [];
    if (activeFilterView !== undefined && activeFilterView.includeTags.length === 1) {
      const singleTag = activeFilterView.includeTags[0];
      if (singleTag !== undefined) {
        extraContextTags.push(singleTag);
      }
    }
    if (selectedSearchTags.length === 1) {
      const singleSearchTag = selectedSearchTags[0];
      if (singleSearchTag !== undefined) {
        extraContextTags.push(singleSearchTag);
      }
    }

    const basePayload = api.buildQuickAddTaskPayload(cleanInput, extraContextTags);
    let pinnedEntryFlag: boolean | undefined;
    if (activeViewId === undefined && activeScope === 'pinned') {
      pinnedEntryFlag = true;
    }

    setCreatingQuickTask(true);
    try {
      const created = await api.createTask({
        ...basePayload,
        pinnedEntry: pinnedEntryFlag,
      });
      setTasks((prevList) => [created, ...prevList]);
      setSelectedTaskId(created.id);
      setQuickAddText('');
      void message.success(`已创建「${created.title}」`);
    } catch (err: unknown) {
      void message.error(`创建任务失败：${formatTaskActionError(err)}`);
    } finally {
      setCreatingQuickTask(false);
    }
  };

  /** 局部更新任务字段，处理 409 lockTags 互斥锁冲突并同步本地列表。 */
  const handlePatchTask = react.useCallback(
    async (taskId: string, patch: types.UpdateTaskInput, options?: PatchTaskOptions): Promise<void> => {
      savingCountRef.current += 1;
      setSavingTask(true);
      try {
        const updated = await api.updateTask(taskId, patch);
        setTasks((prevList) =>
          prevList.map((item) => {
            if (item.id === updated.id) return updated;

            return item;
          }),
        );
      } catch (err: unknown) {
        if (options?.silentError !== true) {
          void message.error(`更新失败：${formatTaskActionError(err)}`);
        }
        throw err;
      } finally {
        savingCountRef.current = Math.max(0, savingCountRef.current - 1);
        setSavingTask(savingCountRef.current > 0);
      }
    },
    [message],
  );

  /** 一键切换任务完成态（done <-> todo），同步维护 `#状态.已完成` / `#状态.待办`。 */
  const handleQuickToggleDone = async (taskRecord: types.TaskRecord): Promise<void> => {
    let nextStatusVal = '已完成';
    if (taskRecord.status === 'done') {
      nextStatusVal = '待办';
    }
    const patch = api.buildEnumTagPatch({
      task: taskRecord,
      groupName: '状态',
      nextValue: nextStatusVal,
    });
    await handlePatchTask(taskRecord.id, patch);
  };

  /** 删除指定任务并平滑切换选中项。 */
  const handleDeleteTask = async (taskId: string): Promise<void> => {
    try {
      await api.deleteTask(taskId);
      setTasks((prevList) => {
        const nextList = prevList.filter((item) => item.id !== taskId);
        if (selectedTaskId === taskId) {
          setSelectedTaskId(nextList[0]?.id);
          setMobileDetailOpen(false);
        }
        return nextList;
      });
      void message.success('已删除任务');
    } catch (err: unknown) {
      void message.error(`删除任务失败：${formatTaskActionError(err)}`);
    }
  };

  /** 替换内存列表中的单条最新任务记录（供原子追加回复接口回调使用）。 */
  const handleReplaceTaskRecord = react.useCallback((updatedTask: types.TaskRecord): void => {
    setTasks((prevList) =>
      prevList.map((item) => {
        if (item.id === updatedTask.id) return updatedTask;

        return item;
      }),
    );
  }, []);

  /** 调用 GET ./api/tasks/export 一键导出本地 JSON 快照留底。 */
  const handleExportTasksBackup = async (): Promise<void> => {
    if (exportingSnapshot) return;

    setExportingSnapshot(true);
    try {
      const snapshot = await api.exportTasksSnapshot();
      const jsonContent = JSON.stringify(snapshot, null, 2);
      const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const stamp = formatBackupFileStamp(snapshot.exportedAt || Date.now());
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `jimubots-tasks-${stamp}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(blobUrl);
      void message.success(`已导出 ${String(snapshot.count)} 条任务本地快照`);
    } catch (err: unknown) {
      void message.error(`本地备份导出失败：${formatTaskActionError(err)}`);
    } finally {
      setExportingSnapshot(false);
    }
  };

  const sidebarNode = (
    <TaskFilterSidebar
      tasks={tasks}
      activeScope={activeScope}
      filterViews={filterViews}
      activeViewId={activeViewId}
      selectedSearchTags={selectedSearchTags}
      tagFrequencies={tagFrequencies}
      onSelectScope={(nextScope) => {
        setActiveScope(nextScope);
        setActiveViewId(undefined);
        setMobileFiltersOpen(false);
      }}
      onSelectView={(nextId) => {
        setActiveViewId(nextId);
        setMobileFiltersOpen(false);
      }}
      onToggleQuickTag={(tagName) => {
        handleToggleQuickTag(tagName);
        setMobileFiltersOpen(false);
      }}
      onOpenCreateView={() => {
        setEditingFilterView(undefined);
        setFilterModalOpen(true);
      }}
      onEditView={(view) => {
        setEditingFilterView(view);
        setFilterModalOpen(true);
      }}
      onDeleteView={handleDeleteFilterView}
    />
  );

  let showMobileDetail = false;
  if (props.isCompactViewport && mobileDetailOpen && selectedTask !== undefined) {
    showMobileDetail = true;
  }

  react.useEffect(() => {
    props.onMobileDetailOpenChange?.(showMobileDetail);
  }, [showMobileDetail, props.onMobileDetailOpenChange]);

  react.useEffect(() => {
    return () => {
      props.onMobileDetailOpenChange?.(false);
    };
  }, [props.onMobileDetailOpenChange]);

  //M 响应交互引导指令：清单步骤收起移动端详情，详情步骤自动选中首条任务并展示正文与标签栏。
  react.useEffect(() => {
    const cmd = props.guideFocusCommand;
    if (cmd === undefined || cmd.seq === handledGuideSeqRef.current) return;

    if (cmd.focus === 'list') {
      handledGuideSeqRef.current = cmd.seq;
      setMobileFiltersOpen(false);
      setMobileDetailOpen(false);
      return;
    }

    const fallbackTask = filteredTasks[0] ?? tasks[0];
    if (selectedTaskId === undefined && fallbackTask !== undefined) {
      setSelectedTaskId(fallbackTask.id);
    }
    if (props.isCompactViewport && (selectedTaskId !== undefined || fallbackTask !== undefined)) {
      setMobileDetailOpen(true);
    }
    if (tasks.length > 0 || !loadingTasks) {
      handledGuideSeqRef.current = cmd.seq;
    }
  }, [props.guideFocusCommand, props.isCompactViewport, selectedTaskId, filteredTasks, tasks, loadingTasks]);

  let leftPaneStyle: react.CSSProperties | undefined;
  let middlePaneStyle: react.CSSProperties | undefined;
  if (!props.isCompactViewport) {
    leftPaneStyle = { width: paneWidths.leftWidth, flexBasis: paneWidths.leftWidth };
    middlePaneStyle = { width: paneWidths.middleWidth, flexBasis: paneWidths.middleWidth };
  }

  return (
    <div className="jb-tasks-shell">
      {/* 极简单行顶部工具栏：1 条宽大统一标签+模糊搜索栏 + 3~4 个轻图标按钮 */}
      {!showMobileDetail && (
        <header className="jb-tasks-topbar">
          {props.isCompactViewport && (
            <antd.Button
              size="small"
              data-tour="tasks-left-views"
              icon={<antdIcons.FilterOutlined />}
              aria-label="打开左侧视图与标签"
              onClick={() => setMobileFiltersOpen(true)}
            />
          )}

          <UnifiedTagSearchBar
            selectedTags={selectedSearchTags}
            searchInputText={searchInputText}
            enumTagGroups={enumTagGroups}
            tagFrequencies={tagFrequencies}
            onChangeSelectedTags={setSelectedSearchTags}
            onChangeSearchInput={setSearchInputText}
          />

          <div className="jb-tasks-topbar__actions">
            {props.isCompactViewport && (
              <antd.Button
                size="small"
                type="primary"
                icon={<antdIcons.PlusOutlined />}
                aria-label="快速新建任务"
                onClick={() => quickAddInputRef.current?.focus()}
              />
            )}
            <antd.Tooltip title="标签属性设置（自定义枚举下拉标签）">
              <antd.Button
                size="small"
                type="text"
                data-tour="tasks-enum-settings"
                icon={<antdIcons.SettingOutlined />}
                aria-label="标签属性设置"
                onClick={() => setEnumModalOpen(true)}
              />
            </antd.Tooltip>
            {!props.isCompactViewport && (
              <>
                <antd.Tooltip title="刷新任务列表">
                  <antd.Button
                    size="small"
                    type="text"
                    icon={<antdIcons.ReloadOutlined />}
                    loading={loadingTasks}
                    aria-label="刷新任务列表"
                    onClick={() => void refreshTasks()}
                  />
                </antd.Tooltip>
                <antd.Tooltip title="一键导出本地 JSON 备份">
                  <antd.Button
                    size="small"
                    type="text"
                    data-tour="tasks-backup"
                    icon={<antdIcons.DownloadOutlined />}
                    loading={exportingSnapshot}
                    aria-label="导出本地备份"
                    onClick={() => void handleExportTasksBackup()}
                  />
                </antd.Tooltip>
              </>
            )}
            {props.standaloneWorkbench === true && (
              <antd.Tooltip title="返回全功能主控台">
                <antd.Button
                  size="small"
                  type="text"
                  icon={<antdIcons.RollbackOutlined />}
                  aria-label="返回主控台"
                  onClick={() => window.location.assign('../')}
                />
              </antd.Tooltip>
            )}
          </div>
        </header>
      )}

      {/* 三栏主体（支持桌面端双条平滑鼠标拖拽调宽） */}
      <div className="jb-tasks-body">
        {!props.isCompactViewport && (
          <>
            <aside
              className="jb-tasks-sidebar"
              data-tour="tasks-left-views"
              style={leftPaneStyle}
              aria-label="任务视图与标签"
            >
              {sidebarNode}
            </aside>
            <div
              className="jb-split-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整左侧视图栏宽度"
              data-dragging={draggingDivider === 'left'}
              onPointerDown={(ev) => {
                ev.preventDefault();
                handleStartPaneDrag('left', ev.clientX);
              }}
            />
          </>
        )}

        {(!props.isCompactViewport || !showMobileDetail) && (
          <section className="jb-tasks-list-pane" style={middlePaneStyle} aria-label="任务清单">
            {/* 顶部固定单行回车快速新建栏 */}
            <div className="jb-quick-add-bar" data-tour="tasks-quick-add">
              <input
                ref={quickAddInputRef}
                type="text"
                className="jb-quick-add-bar__input"
                autoComplete="off"
                name="jb-task-quick-add"
                value={quickAddText}
                disabled={creatingQuickTask}
                placeholder="+ 添加任务，回车快速创建（可附 #标签）…"
                onChange={(ev) => setQuickAddText(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void handleQuickAddSubmit();
                  }
                }}
              />
              {quickAddText.trim().length > 0 && (
                <button
                  type="button"
                  className="jb-quick-add-bar__btn"
                  disabled={creatingQuickTask}
                  onClick={() => void handleQuickAddSubmit()}
                >
                  回车创建
                </button>
              )}
            </div>

            <div className="jb-tasks-list-stage" data-tour="tasks-single-rows">
            {!tasksAvailable && (
              <div style={{ padding: 12 }}>
                <antd.Alert
                  type="info"
                  showIcon
                  message="任务插件（./api/tasks）暂未挂载"
                  description="当前后端返回 HTTP 404，请确认后端已启用 tasks 插件。"
                />
              </div>
            )}

            {tasksAvailable && loadError !== undefined && (
              <div style={{ padding: 12 }}>
                <antd.Alert type="warning" showIcon message="加载任务失败" description={loadError} />
              </div>
            )}

            {tasksAvailable && loadingTasks && tasks.length === 0 && (
              <div className="jb-ops-loading">
                <antd.Spin />
                <span>正在拉取任务清单…</span>
              </div>
            )}

            {tasksAvailable && !loadingTasks && loadError === undefined && filteredTasks.length === 0 && (
              <div className="jb-tasks-empty">
                <antd.Empty
                  image={antd.Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂无匹配任务，可直接在上方回车新建或清空搜索条件"
                />
              </div>
            )}

            {/* 单行极简紧凑任务列表（38~42px 行高，一屏轻松浏览 15~20 条） */}
            {tasksAvailable && filteredTasks.length > 0 && (
              <virtuoso.Virtuoso
                className="jb-virtuoso-list"
                data={filteredTasks}
                computeItemKey={(_index, taskItem) => taskItem.id}
                increaseViewportBy={400}
                itemContent={(_index, taskItem) => {
                  const isSelected = taskItem.id === selectedTaskId;
                  const isDone = taskItem.status === 'done';
                  const badges = buildCompactRowBadges(taskItem);
                  let toggleTitle = '点击标记完成';
                  if (isDone) {
                    toggleTitle = '点击恢复为待办';
                  }

                  return (
                    <div className="jb-task-vrow jb-task-vrow--compact">
                      <div
                        className="jb-task-row"
                        data-active={isSelected}
                        data-done={isDone}
                        data-pinned={taskItem.pinnedEntry === true}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setSelectedTaskId(taskItem.id);
                          setMobileDetailOpen(true);
                        }}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter' || ev.key === ' ') {
                            ev.preventDefault();
                            setSelectedTaskId(taskItem.id);
                            setMobileDetailOpen(true);
                          }
                        }}
                      >
                        <button
                          type="button"
                          className="jb-task-check-btn"
                          data-done={isDone}
                          aria-label={toggleTitle}
                          title={toggleTitle}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void handleQuickToggleDone(taskItem);
                          }}
                        >
                          {isDone && <antdIcons.CheckOutlined />}
                        </button>

                        {taskItem.pinnedEntry === true && (
                          <span className="jb-task-row__pin" title="常驻置顶">
                            📌
                          </span>
                        )}

                        <span className="jb-task-row__title" title={taskItem.title}>
                          {taskItem.title}
                        </span>

                        <span className="jb-task-row__badges">
                          {badges.priorityCode !== undefined && (
                            <span className="jb-row-badge" data-tone={badges.priorityCode.toLowerCase()}>
                              {badges.priorityCode}
                            </span>
                          )}
                          {badges.contextLabel !== undefined && (
                            <span className="jb-row-badge" data-tone={badges.contextTone}>
                              {badges.contextLabel}
                            </span>
                          )}
                        </span>
                      </div>
                    </div>
                  );
                }}
              />
            )}
            </div>
          </section>
        )}

        {!props.isCompactViewport && (
          <div
            className="jb-split-handle"
            data-tour="tasks-split-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整中间清单栏宽度"
            data-dragging={draggingDivider === 'middle'}
            onPointerDown={(ev) => {
              ev.preventDefault();
              handleStartPaneDrag('middle', ev.clientX);
            }}
          />
        )}

        {(!props.isCompactViewport || showMobileDetail) && (
          <section className="jb-tasks-detail-pane" aria-label="任务正文与协同跟帖">
            <TaskDetailPane
              taskRecord={selectedTask}
              botList={props.botList}
              enumTagGroups={enumTagGroups}
              savingTask={savingTask}
              isCompactViewport={props.isCompactViewport}
              onBackToList={() => setMobileDetailOpen(false)}
              onPatchTask={handlePatchTask}
              onTaskReplaced={handleReplaceTaskRecord}
              onDeleteTask={handleDeleteTask}
              onQuickFilterTag={handleToggleQuickTag}
              onOpenEnumSettings={() => setEnumModalOpen(true)}
              onDirtyStateChange={props.onDirtyStateChange}
              flushSaveRef={detailFlushSaveRef}
            />
          </section>
        )}
      </div>

      {/* 手机端左侧视图与标签抽屉 */}
      <antd.Drawer
        open={mobileFiltersOpen}
        placement="left"
        title="视图与核心标签"
        size={280}
        onClose={() => setMobileFiltersOpen(false)}
        styles={{ body: { padding: '10px', height: '100%' } }}
      >
        {sidebarNode}
      </antd.Drawer>

      {/* 新建 / 编辑自定义动态筛选视图弹窗 */}
      <FilterViewModal
        open={filterModalOpen}
        editingView={editingFilterView}
        availableTags={allAvailableTags}
        onCancel={() => {
          setFilterModalOpen(false);
          setEditingFilterView(undefined);
        }}
        onSave={handleSaveFilterView}
      />

      {/* ⚙️ 标签属性设置（自定义枚举下拉标签组）弹窗 */}
      <EnumTagGroupsModal
        open={enumModalOpen}
        groups={enumTagGroups}
        onCancel={() => setEnumModalOpen(false)}
        onSave={(nextGroups) => {
          localPrefsMutationRef.current += 1;
          setEnumTagGroups(nextGroups);
          api.saveEnumTagGroups(nextGroups);
          void api.patchUserPreferences({ enumTagGroups: nextGroups });
          setEnumModalOpen(false);
          void message.success(`已保存 ${String(nextGroups.length)} 组标签属性配置`);
        }}
      />
    </div>
  );
}
