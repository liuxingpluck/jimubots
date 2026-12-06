/**
 * 积木 AI 「工作清单 / 工作台」左侧筛选栏组件（ChecklistSidebar）：
 * 1. 顶部实时关键词搜索框（同时匹配标题、正文、标签与进展记录块）；
 * 2. 状态筛选 3 项（未完成默认 / 全部 / 已完成）及实时条数徽章；
 * 3. 全量 `#标签` 按频次降序聚合云，支持小过滤框、点击多选交集（AND）与一键清空筛选。
 * 挂载方：web/plugins/checklist/ChecklistView.tsx（桌面左侧栏与移动端 Drawer 共用）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as checklistStoreMod from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as helpers from './ChecklistHelpers.ts';

/** 左侧筛选栏组件属性契约。 */
export interface ChecklistSidebarProps {
  /** 移动端抽屉内选择筛选条件后的可选收起回调。 */
  readonly onAfterSelectFilter?: () => void;
}

/** 左侧状态筛选单行展示元数据。 */
interface StatusNavOption {
  /** 对应的状态筛选枚举值。 */
  readonly value: checklistTypes.ChecklistStatusFilter;
  /** 中文状态菜单文案。 */
  readonly label: string;
  /** 状态项左侧图标元素。 */
  readonly icon: react.JSX.Element;
  /** 当前对应的实时任务条数。 */
  readonly count: number;
}

/**
 * 渲染工作清单左侧检索、状态导航与标签多选筛选云。
 * 挂载方：web/plugins/checklist/ChecklistView.tsx。
 * @param props 筛选栏可选交互回调属性。
 * @returns 左侧筛选栏 JSX 元素。
 */
export function ChecklistSidebar(props: ChecklistSidebarProps): react.JSX.Element {

  //==========================================================
  //  1. 订阅工作清单全量任务与当前筛选条件状态
  //==========================================================
  /** 全量任务条目数组（用于状态计数与标签云频次聚合）。 */
  const items = checklistStoreMod.useChecklistStore((state) => state.items);
  /** 当前激活的完成状态筛选值。 */
  const statusFilter = checklistStoreMod.useChecklistStore((state) => state.statusFilter);
  /** 当前已选中的多选标签数组。 */
  const selectedTags = checklistStoreMod.useChecklistStore((state) => state.selectedTags);
  /** 当前多标签组合筛选逻辑（且 AND / 或 OR）。 */
  const tagMatchMode = checklistStoreMod.useChecklistStore((state) => state.tagMatchMode);
  /** 当前顶部实时关键词检索词。 */
  const searchKeyword = checklistStoreMod.useChecklistStore((state) => state.searchKeyword);
  /** 切换任务状态筛选动作。 */
  const setStatusFilter = checklistStoreMod.useChecklistStore((state) => state.setStatusFilter);
  /** 切换单个标签多选状态动作。 */
  const toggleTagFilter = checklistStoreMod.useChecklistStore((state) => state.toggleTagFilter);
  /** 切换标签且/或组合筛选逻辑动作。 */
  const toggleTagMatchMode = checklistStoreMod.useChecklistStore((state) => state.toggleTagMatchMode);
  /** 更新实时搜索关键词动作。 */
  const setSearchKeyword = checklistStoreMod.useChecklistStore((state) => state.setSearchKeyword);
  /** 一键重置全部筛选条件动作。 */
  const clearAllFilters = checklistStoreMod.useChecklistStore((state) => state.clearAllFilters);
  /** 关闭详情面板返回任务卡片列表动作。 */
  const closeDetail = checklistStoreMod.useChecklistStore((state) => state.closeDetail);

  /** 标签云本地过滤输入框文本（仅过滤左侧标签列表展示，不影响任务查询）。 */
  const [tagFilterText, setTagFilterText] = react.useState<string>('');

  //==========================================================
  //  2. 实时聚合未完成/全部/已完成条数与全量标签频次云
  //==========================================================
  /** 实时计算未完成、全部与已完成任务条数。 */
  const statusCounts = react.useMemo(() => {
    let todoCount = 0;
    let doneCount = 0;
    for (const item of items) {
      if (item.done) {
        doneCount += 1;
      }
      if (!item.done) {
        todoCount += 1;
      }
    }
    return { todoCount, doneCount, allCount: items.length };
  }, [items]);

  /** 全量任务的 `#标签` 频次降序聚合列表。 */
  const allTagCounts = react.useMemo(() => {
    return helpers.buildTagCloudCounts({ items });
  }, [items]);

  /** 经过标签小过滤框筛选后的可见标签云数组。 */
  const visibleTagCounts = react.useMemo(() => {
    const cleanFilter = formatUtils.normalizeTagText({ raw: tagFilterText }).toLowerCase();
    if (cleanFilter.length === 0) return allTagCounts;

    return allTagCounts.filter((entry) => entry.tag.toLowerCase().includes(cleanFilter));
  }, [allTagCounts, tagFilterText]);

  /** 左侧状态筛选 3 项配置清单（未完成置顶默认、全部、已完成）。 */
  const statusOptions: readonly StatusNavOption[] = [
    {
      value: 'todo',
      label: '未完成',
      icon: <antdIcons.ClockCircleOutlined />,
      count: statusCounts.todoCount,
    },
    {
      value: 'all',
      label: '全部任务',
      icon: <antdIcons.UnorderedListOutlined />,
      count: statusCounts.allCount,
    },
    {
      value: 'done',
      label: '已完成',
      icon: <antdIcons.CheckCircleOutlined />,
      count: statusCounts.doneCount,
    },
  ];

  /** 当前是否存在非默认的筛选条件（决定清空按钮可用状态）。 */
  const hasActiveFilters =
    searchKeyword.trim().length > 0
    || selectedTags.length > 0
    || tagMatchMode !== 'and'
    || statusFilter !== 'todo'
    || tagFilterText.trim().length > 0;

  let tagHeadingSuffix = '多选交集';
  let tagModeBtnLabel = '且';
  let tagModeBtnTitle = '当前：同时包含全部所选标签（且 AND），点击切换为「或」';
  if (tagMatchMode === 'or') {
    tagHeadingSuffix = '多选并集';
    tagModeBtnLabel = '或';
    tagModeBtnTitle = '当前：包含任一所选标签（或 OR），点击切换为「且」';
  }

  //==========================================================
  //  3. 绑定状态点击、标签点击与一键清空交互事件
  //==========================================================
  /** 切换任务状态筛选并自动返回卡片列表（按需关闭移动端抽屉）。 */
  const handleSelectStatus = (nextStatus: checklistTypes.ChecklistStatusFilter): void => {
    setStatusFilter({ status: nextStatus });
    closeDetail();
    if (props.onAfterSelectFilter !== undefined) {
      props.onAfterSelectFilter();
    }
  };

  /** 点击清空全部检索词、标签选择、状态与标签云小过滤框。 */
  const handleClearAll = (): void => {
    setTagFilterText('');
    clearAllFilters();
    closeDetail();
  };

  return (
    <div className="jb-chk-sidebar-body">
      <div className="jb-chk-sidebar-section">
        <div className="jb-section-head">
          <span className="jb-section-head__title">
            <antdIcons.CheckSquareOutlined />
            <span>工作清单筛选</span>
          </span>
          {hasActiveFilters && (
            <antd.Button
              type="link"
              size="small"
              className="jb-chk-clear-btn"
              icon={<antdIcons.ClearOutlined />}
              onClick={handleClearAll}
            >
              清空筛选
            </antd.Button>
          )}
        </div>

        <antd.Input
          size="small"
          allowClear
          value={searchKeyword}
          prefix={<antdIcons.SearchOutlined className="jb-chk-search-icon" />}
          placeholder="搜索标题、正文、标签或进展…"
          aria-label="搜索工作清单任务"
          onChange={(ev) => setSearchKeyword({ keyword: ev.target.value })}
        />
      </div>

      <div className="jb-chk-sidebar-section">
        <div className="jb-chk-subhead">
          <span>任务状态</span>
        </div>
        <div className="jb-chk-status-list" role="tablist" aria-label="按状态筛选任务">
          {statusOptions.map((opt) => {
            const active = statusFilter === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={active}
                className="jb-chk-status-item"
                data-active={active}
                onClick={() => handleSelectStatus(opt.value)}
              >
                <span className="jb-chk-status-item__main">
                  <span className="jb-chk-status-item__icon">{opt.icon}</span>
                  <span>{opt.label}</span>
                </span>
                <span className="jb-chk-status-item__count">{String(opt.count)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="jb-chk-sidebar-section jb-chk-sidebar-section--grow">
        <div className="jb-chk-subhead">
          <span className="jb-chk-subhead__title">
            <antdIcons.TagOutlined />
            <span>标签筛选（{tagHeadingSuffix}）</span>
          </span>
          <span className="jb-chk-subhead__right">
            <button
              type="button"
              className="jb-tag-mode-btn"
              data-mode={tagMatchMode}
              aria-label="切换标签且/或组合筛选"
              title={tagModeBtnTitle}
              onClick={toggleTagMatchMode}
            >
              {tagModeBtnLabel}
            </button>
            <span className="jb-chk-subhead__meta">{String(allTagCounts.length)}</span>
          </span>
        </div>

        {allTagCounts.length > 0 && (
          <antd.Input
            size="small"
            allowClear
            value={tagFilterText}
            placeholder="过滤标签名…"
            aria-label="过滤标签列表"
            className="jb-chk-tag-search"
            onChange={(ev) => setTagFilterText(ev.target.value)}
          />
        )}

        <div className="jb-chk-tag-cloud" aria-label="标签筛选云">
          {allTagCounts.length === 0 && (
            <div className="jb-empty-hint">暂无标签，新建任务时输入 #标签 即可自动聚合</div>
          )}

          {allTagCounts.length > 0 && visibleTagCounts.length === 0 && (
            <div className="jb-empty-hint">未找到匹配「{tagFilterText.trim()}」的标签</div>
          )}

          {visibleTagCounts.map((entry) => {
            const isSelected = selectedTags.includes(entry.tag);
            return (
              <button
                key={entry.tag}
                type="button"
                className="jb-chk-tag-pill"
                data-active={isSelected}
                aria-pressed={isSelected}
                title={`点击筛选含 #${entry.tag} 的任务（共 ${String(entry.count)} 条）`}
                onClick={() => {
                  toggleTagFilter({ tag: entry.tag });
                  closeDetail();
                }}
              >
                <span className="jb-chk-tag-pill__name">#{entry.tag}</span>
                <span className="jb-chk-tag-pill__count">{String(entry.count)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
