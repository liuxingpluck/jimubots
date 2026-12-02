/**
 * JimuBots v0.8.006 交互式引导中心与聚光灯引擎（Interactive Guided Tour Hub）：
 * - GuideHubDrawer：提供 7 大专题目录、学习进度条、实时关键词搜索、当前页推荐置顶、手风琴步骤明细与单步精准定位；
 * - InteractiveTourOverlay：基于 antd.Tour 动态解析真实可见 DOM 节点，自动切页/开抽屉/选任务并以聚光灯实地引导。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as consoleCaps from './ConsoleCapabilities.ts';
import * as guideData from './GuideData.ts';
import type * as types from './Types.ts';

/** 当前激活的聚光灯引导运行态快照。 */
export interface ActiveGuideTourState {
  readonly topicId: string;       /** 当前正在播放的专题 ID */
  readonly stepIndex: number;     /** 当前所处步骤下标（从 0 开始） */
  readonly launchSeq: number;     /** 每次触发定位的自增序号（用于重复定位同一步也能重新对齐） */
}

/** 交互引导目录抽屉组件属性。 */
export interface GuideHubDrawerProps {
  readonly open: boolean;                                               /** 引导目录抽屉是否打开 */
  readonly drawerSize: number | string;                                 /** 抽屉宽度（桌面 560 / 手机 100%） */
  readonly activeMode: types.PrimaryConsoleMode;                        /** 当前用户所在主工作模式（用于推荐置顶） */
  readonly completedTopicIds: readonly string[];                        /** 已完成的专题 ID 列表 */
  readonly capabilities?: consoleCaps.ConsoleCapabilities;              /** 可选模块可见性能力开关 */
  readonly onClose: () => void;                                         /** 关闭目录抽屉回调 */
  readonly onStartTour: (topicId: string, stepIndex?: number) => void;  /** 启动专题或精准定位某一步回调 */
  readonly onResetProgress: () => void;                                 /** 重置全部学习进度回调 */
}

/** 聚光灯交互控制器组件属性。 */
export interface InteractiveTourOverlayProps {
  readonly activeTour: ActiveGuideTourState | undefined;             /** 当前激活的聚光灯状态（关闭时为 undefined） */
  readonly isCompactViewport: boolean;                               /** 是否为手机端窄屏（< 768px） */
  readonly capabilities?: consoleCaps.ConsoleCapabilities;           /** 可选模块可见性能力开关 */
  readonly onPrepareStep: (step: guideData.GuideStepSpec) => void;   /** 切步前置动作（切模式/开抽屉/选任务/切页签） */
  readonly onChangeStep: (nextIndex: number) => void;                /** 步进切换回调 */
  readonly onFinishTopic: (topicId: string) => void;                 /** 走完最后一步标记专题完成回调 */
  readonly onCloseTour: () => void;                                  /** 关闭聚光灯回调 */
  readonly onBackToHub: () => void;                                  /** 从气泡底栏快捷返回引导目录回调 */
}

/** 目录搜索栏下方一键直达高频热词。 */
const GUIDE_HOT_KEYWORDS: readonly string[] = ['自动保存', '拖拽', '枚举', '用户管理', '停止', '写锁', '同心圆'];

/** 主模式中文短标查表（遵循 JM003 禁 switch）。 */
const MODE_LABEL_MAP: Readonly<Record<types.PrimaryConsoleMode, string>> = {
  bots: '对话',           /** Bots 对话模式 */
  tasks: '工作清单',      /** 任务清单模式 */
  workspace: '工作区',    /** Workspace 工作区模式 */
  tutorial: '架构教程',   /** 平台架构教程模式 */
};

/**
 * 将专题预计耗时秒数格式化为清晰中文标签。
 * @param estimatedSec 预计耗时秒数。
 * @returns 可读耗时字符串（如 `约 1 分钟`、`约 90 秒`）。
 */
function formatEstimatedDuration(estimatedSec: number): string {
  if (estimatedSec >= 60 && estimatedSec % 60 === 0) return `约 ${String(estimatedSec / 60)} 分钟`;

  return `约 ${String(estimatedSec)} 秒`;
}

/**
 * 判断 DOM 节点当前在页面中是否真实可见（宽高大于 0 且未被 CSS 隐藏）。
 * @param element 待检测的 DOM 元素。
 * @returns 真实可见返回 true。
 */
function isElementVisuallyRendered(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;

  const computed = window.getComputedStyle(element);
  if (computed.display === 'none' || computed.visibility === 'hidden') return false;
  if (computed.opacity === '0') return false;

  return true;
}

/**
 * 按 `data-tour` 锚点 ID 查找当前视口中第一个真实可见的 DOM 元素。
 * @param anchorId 锚点标识（缺省时返回 null 表示居中展示）。
 * @returns 命中的可见 HTMLElement 或 null。
 */
export function findVisibleTourTarget(anchorId: string | undefined): HTMLElement | null {
  if (anchorId === undefined || anchorId.trim().length === 0) return null;
  if (typeof document === 'undefined') return null;

  const escapedId = anchorId.replace(/["\\]/gu, '');
  const matchedNodes = document.querySelectorAll<HTMLElement>(`[data-tour="${escapedId}"]`);
  for (const candidateEl of matchedNodes) {
    if (isElementVisuallyRendered(candidateEl)) return candidateEl;
  }
  return null;
}

/**
 * 计算当前步骤在桌面端与移动端下最稳妥的气泡弹出方位。
 * @param rawPlacement 步骤首选方位。
 * @param hasTarget 是否成功挂载到真实可见 DOM 节点。
 * @param isCompactViewport 是否为手机端窄屏。
 * @returns 适配后的 AntD Tour Placement。
 */
function resolveEffectivePlacement(
  rawPlacement: guideData.GuideStepPlacement | undefined,
  hasTarget: boolean,
  isCompactViewport: boolean,
): guideData.GuideStepPlacement {
  if (!hasTarget) return 'center';

  const preferred = rawPlacement ?? 'bottom';
  if (isCompactViewport && (preferred === 'left' || preferred === 'right')) return 'bottom';

  return preferred;
}

/**
 * 渲染交互式引导目录中心抽屉（GuideHubDrawer）：
 * 支持学习进度统计、关键词搜索自动展开匹配步骤、当前页面专题推荐置顶、单步精准聚光灯定位。
 * @param props 抽屉属性。
 * @returns AntD Drawer DOM。
 */
export function GuideHubDrawer(props: GuideHubDrawerProps): react.JSX.Element {
  const [searchQuery, setSearchQuery] = react.useState<string>('');
  const [manualExpandedIds, setManualExpandedIds] = react.useState<readonly string[]>([]);

  const activeCaps = props.capabilities ?? consoleCaps.createDefaultCapabilities();
  const visibleTopics = react.useMemo(
    () => consoleCaps.filterGuideTopicsByCapabilities(guideData.GUIDE_TOPICS, activeCaps),
    [activeCaps],
  );
  const totalTopics = visibleTopics.length;
  let totalSteps = 0;
  for (const visibleTopic of visibleTopics) {
    totalSteps += visibleTopic.steps.length;
  }
  const visibleTopicIdSet = react.useMemo(() => new Set(visibleTopics.map((item) => item.id)), [visibleTopics]);
  const completedSet = react.useMemo(
    () => new Set(props.completedTopicIds.filter((topicId) => visibleTopicIdSet.has(topicId))),
    [props.completedTopicIds, visibleTopicIdSet],
  );
  const completedCount = completedSet.size;
  const progressPercent = Math.round((completedCount / Math.max(1, totalTopics)) * 100);

  const filteredMatches = react.useMemo(
    () => consoleCaps.filterGuideMatchesByCapabilities(searchQuery, props.activeMode, activeCaps),
    [searchQuery, props.activeMode, activeCaps],
  );
  const hasSearchQuery = searchQuery.trim().length > 0;
  const activeModeName = MODE_LABEL_MAP[props.activeMode] ?? '对话';

  /** 切换单个专题的手风琴展开与收起状态。 */
  const handleToggleTopicExpand = (topicId: string): void => {
    setManualExpandedIds((prevIds) => {
      if (prevIds.includes(topicId)) return prevIds.filter((existingId) => existingId !== topicId);

      return [...prevIds, topicId];
    });
  };

  return (
    <antd.Drawer
      open={props.open}
      title={
        <div className="jb-guide-drawer-title">
          <antdIcons.CompassOutlined className="jb-guide-drawer-title__icon" />
          <span>交互式功能引导中心</span>
          <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
            {String(totalTopics)} 专题 · {String(totalSteps)} 步
          </antd.Tag>
        </div>
      }
      size={props.drawerSize}
      onClose={props.onClose}
      styles={{ wrapper: { maxWidth: '100vw' }, body: { padding: '14px 16px 24px' } }}
    >
      <div className="jb-guide-hub">
        {/* 顶部学习进度条与重置按钮 */}
        <section className="jb-guide-progress-card" aria-label="交互引导学习进度">
          <div className="jb-guide-progress-card__head">
            <span className="jb-guide-progress-card__label">
              已掌握 <strong>{String(completedCount)}</strong> / {String(totalTopics)} 专题
            </span>
            <div className="jb-guide-progress-card__tools">
              <span className="jb-mono-chip">当前页：{activeModeName}</span>
              {completedCount > 0 && (
                <antd.Popconfirm
                  title="重置全部学习进度？"
                  description="仅清除本地已学勾标，不会影响任何业务数据。"
                  okText="确认重置"
                  cancelText="取消"
                  onConfirm={props.onResetProgress}
                >
                  <antd.Button
                    size="small"
                    type="text"
                    icon={<antdIcons.UndoOutlined />}
                    aria-label="重置学习进度"
                  >
                    重置进度
                  </antd.Button>
                </antd.Popconfirm>
              )}
            </div>
          </div>
          <antd.Progress
            percent={progressPercent}
            size="small"
            showInfo={false}
            strokeColor="var(--jb-accent)"
          />
          <p className="jb-guide-progress-card__hint">
            点任意专题「🔦 开始实地引导」绕场速通，或展开步骤点「🎯 定位这一步」直指真实控件。
          </p>
        </section>

        {/* 关键词实时检索栏 + 热词速选 */}
        <section className="jb-guide-search-block" aria-label="搜索功能引导">
          <antd.Input
            allowClear
            autoComplete="off"
            name="jb-guide-search"
            prefix={<antdIcons.SearchOutlined />}
            placeholder="搜功能或关键词：如 自动保存、拖拽、用户管理、停止、枚举…"
            value={searchQuery}
            onChange={(ev) => setSearchQuery(ev.target.value)}
          />
          <div className="jb-guide-hot-pills">
            <span className="jb-guide-hot-pills__label">热搜：</span>
            {GUIDE_HOT_KEYWORDS.map((hotWord) => {
              const isSelectedHot = searchQuery.trim().toLowerCase() === hotWord.toLowerCase();
              return (
                <button
                  key={hotWord}
                  type="button"
                  className="jb-guide-hot-pill"
                  data-active={isSelectedHot}
                  onClick={() => {
                    if (isSelectedHot) {
                      setSearchQuery('');
                      return;
                    }
                    setSearchQuery(hotWord);
                  }}
                >
                  {hotWord}
                </button>
              );
            })}
          </div>
        </section>

        {/* 无命中空态 */}
        {filteredMatches.length === 0 && (
          <div className="jb-guide-empty">
            <antd.Empty
              image={antd.Empty.PRESENTED_IMAGE_SIMPLE}
              description={`未找到包含「${searchQuery.trim()}」的引导步骤，试试更短的关键词`}
            >
              <antd.Button size="small" onClick={() => setSearchQuery('')}>
                清空搜索
              </antd.Button>
            </antd.Empty>
          </div>
        )}

        {/* 7 大专题卡片列表 */}
        <div className="jb-guide-topic-list">
          {filteredMatches.map((matchEntry) => {
            const topicItem = matchEntry.topic;
            const isCompleted = completedSet.has(topicItem.id);
            const matchedStepSet = new Set(matchEntry.matchedStepIds);
            const autoExpandedBySearch = hasSearchQuery && matchEntry.matchedStepIds.length > 0;
            const isExpanded = autoExpandedBySearch || manualExpandedIds.includes(topicItem.id);

            let expandToggleText = `📖 查看全部 ${String(topicItem.steps.length)} 步细节`;
            let expandToggleIcon = <antdIcons.RightOutlined />;
            if (isExpanded) {
              expandToggleText = `收起 ${String(topicItem.steps.length)} 步细节`;
              expandToggleIcon = <antdIcons.DownOutlined />;
            }

            let startBtnLabel = '🔦 开始实地引导';
            if (isCompleted) {
              startBtnLabel = '🔦 再走一遍';
            }

            return (
              <article
                key={topicItem.id}
                className="jb-guide-topic-card"
                data-recommended={matchEntry.isRecommendedForMode}
                data-completed={isCompleted}
              >
                <div className="jb-guide-topic-card__top">
                  <div className="jb-guide-topic-card__badges">
                    {matchEntry.isRecommendedForMode && (
                      <antd.Tag
                        color="processing"
                        icon={<antdIcons.EnvironmentOutlined />}
                        style={{ marginInlineEnd: 0 }}
                      >
                        当前页推荐
                      </antd.Tag>
                    )}
                    <antd.Tag color="default" style={{ marginInlineEnd: 0 }}>
                      {topicItem.badge}
                    </antd.Tag>
                    <span className="jb-mono-chip">
                      {String(topicItem.steps.length)} 步 · {formatEstimatedDuration(topicItem.estimatedSec)}
                    </span>
                    {isCompleted && (
                      <antd.Tag
                        color="success"
                        icon={<antdIcons.CheckCircleFilled />}
                        style={{ marginInlineEnd: 0 }}
                      >
                        已掌握
                      </antd.Tag>
                    )}
                  </div>

                  <h3 className="jb-guide-topic-card__title">{topicItem.title}</h3>
                  <p className="jb-guide-topic-card__sub">{topicItem.subtitle}</p>
                </div>

                <div className="jb-guide-topic-card__actions">
                  <antd.Button
                    type="primary"
                    size="small"
                    icon={<antdIcons.PlayCircleOutlined />}
                    onClick={() => props.onStartTour(topicItem.id, 0)}
                  >
                    {startBtnLabel}
                  </antd.Button>

                  <button
                    type="button"
                    className="jb-guide-expand-btn"
                    aria-expanded={isExpanded}
                    onClick={() => handleToggleTopicExpand(topicItem.id)}
                  >
                    {expandToggleIcon}
                    <span>{expandToggleText}</span>
                    {hasSearchQuery && matchEntry.matchedStepIds.length > 0 && (
                      <span className="jb-guide-hit-badge">
                        命中 {String(matchEntry.matchedStepIds.length)} 步
                      </span>
                    )}
                  </button>
                </div>

                {isExpanded && (
                  <div className="jb-guide-steps-list">
                    {topicItem.steps.map((stepItem, stepIdx) => {
                      const isHitStep = matchedStepSet.has(stepItem.id);
                      const stepNo = String(stepIdx + 1).padStart(2, '0');
                      return (
                        <div
                          key={stepItem.id}
                          className="jb-guide-step-row"
                          data-matched={isHitStep}
                        >
                          <div className="jb-guide-step-row__head">
                            <div className="jb-guide-step-row__title-wrap">
                              <span className="jb-guide-step-row__no">{stepNo}</span>
                              <strong className="jb-guide-step-row__title">{stepItem.title}</strong>
                              {isHitStep && (
                                <antd.Tag color="gold" style={{ marginInlineEnd: 0 }}>
                                  匹配
                                </antd.Tag>
                              )}
                            </div>
                            <antd.Button
                              size="small"
                              icon={<antdIcons.AimOutlined />}
                              onClick={() => props.onStartTour(topicItem.id, stepIdx)}
                            >
                              🎯 定位这一步
                            </antd.Button>
                          </div>

                          <p className="jb-guide-step-row__summary">{stepItem.summary}</p>

                          <ul className="jb-guide-step-row__actions">
                            {stepItem.actions.map((actionText) => (
                              <li key={actionText}>{actionText}</li>
                            ))}
                          </ul>

                          <div className="jb-guide-step-row__tip">
                            <antdIcons.BulbOutlined />
                            <span>{stepItem.tip}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </div>
    </antd.Drawer>
  );
}

/**
 * 渲染聚光灯交互控制器（InteractiveTourOverlay）：
 * 基于 antd.Tour 驱动真实控件定位，切步时自动完成模式切换、抽屉展开或任务选中，目标不可见时优雅居中兜底。
 * @param props 控制器属性。
 * @returns AntD Tour 聚光灯层或 null。
 */
export function InteractiveTourOverlay(props: InteractiveTourOverlayProps): react.JSX.Element | null {
  const { activeTour, isCompactViewport, onPrepareStep } = props;
  const activeCaps = props.capabilities ?? consoleCaps.createDefaultCapabilities();
  const activeTopic = react.useMemo(() => {
    if (activeTour === undefined) return undefined;

    const visibleTopics = consoleCaps.filterGuideTopicsByCapabilities(guideData.GUIDE_TOPICS, activeCaps);
    const filteredHit = visibleTopics.find((topic) => topic.id === activeTour.topicId);
    if (filteredHit !== undefined) return filteredHit;

    return guideData.getGuideTopicById(activeTour.topicId);
  }, [activeTour, activeCaps]);

  let safeStepIndex = 0;
  if (activeTour !== undefined && activeTopic !== undefined && activeTopic.steps.length > 0) {
    safeStepIndex = Math.max(0, Math.min(activeTour.stepIndex, activeTopic.steps.length - 1));
  }
  const currentStep = activeTopic?.steps[safeStepIndex];

  const [resolvedTargetEl, setResolvedTargetEl] = react.useState<HTMLElement | null>(null);
  const [targetFallbackCentered, setTargetFallbackCentered] = react.useState<boolean>(false);
  const [readyForRender, setReadyForRender] = react.useState<boolean>(false);

  //M 切步时先执行前置界面准备（切模式/开抽屉/选任务），再短延时定位真实可见 DOM 节点并刷新坐标。
  react.useEffect(() => {
    if (activeTour === undefined || currentStep === undefined) {
      setResolvedTargetEl(null);
      setTargetFallbackCentered(false);
      setReadyForRender(false);
      return;
    }

    onPrepareStep(currentStep);

    let settleDelayMs = 120;
    if (currentStep.openSettings === true) {
      settleDelayMs = 300;
    }

    let resizeTimerId: number | undefined;
    const locateTimerId = window.setTimeout(() => {
      const targetNode = findVisibleTourTarget(currentStep.anchorId);
      setResolvedTargetEl(targetNode);
      setTargetFallbackCentered(currentStep.anchorId !== undefined && targetNode === null);
      setReadyForRender(true);

      if (targetNode !== null) {
        try {
          targetNode.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        } catch {
          //G 忽略受限浏览器环境下的 scrollIntoView 异常。
        }
        resizeTimerId = window.setTimeout(() => {
          window.dispatchEvent(new Event('resize'));
        }, 220);
      }
    }, settleDelayMs);

    return () => {
      window.clearTimeout(locateTimerId);
      if (resizeTimerId !== undefined) {
        window.clearTimeout(resizeTimerId);
      }
    };
  }, [activeTour, currentStep, onPrepareStep]);

  if (activeTour === undefined || activeTopic === undefined || currentStep === undefined) {
    return null;
  }

  const totalSteps = activeTopic.steps.length;
  const tourSteps: antd.TourStepProps[] = activeTopic.steps.map((stepSpec, idx) => {
    const isCurrent = idx === safeStepIndex;
    let stepTarget: HTMLElement | null = null;
    if (isCurrent) {
      stepTarget = resolvedTargetEl;
    }
    const effectivePlacement = resolveEffectivePlacement(
      stepSpec.placement,
      stepTarget !== null,
      isCompactViewport,
    );

    let nextButtonLabel = '下一步';
    if (idx === totalSteps - 1) {
      nextButtonLabel = '完成本专题';
    }

    return {
      target: stepTarget,
      placement: effectivePlacement,
      title: (
        <div className="jb-tour-card-title">
          <span className="jb-tour-card-title__topic">{activeTopic.title}</span>
          <span className="jb-tour-card-title__step">{stepSpec.title}</span>
        </div>
      ),
      description: (
        <div className="jb-tour-card-body">
          <p className="jb-tour-card-body__summary">{stepSpec.summary}</p>
          <div className="jb-tour-card-ops">
            <div className="jb-tour-card-ops__head">👆 怎么操作</div>
            <ul className="jb-tour-card-ops__list">
              {stepSpec.actions.map((actionText) => (
                <li key={actionText}>{actionText}</li>
              ))}
            </ul>
          </div>
          <div className="jb-tour-card-tip">
            <antdIcons.BulbOutlined className="jb-tour-card-tip__icon" />
            <span>
              <strong>设计 / 避坑提示：</strong>
              {stepSpec.tip}
            </span>
          </div>
          {isCurrent && targetFallbackCentered && (
            <div className="jb-tour-card-fallback">
              当前视口或权限下该控件暂未展开，已自动居中为你展示完整说明。
            </div>
          )}
        </div>
      ),
      prevButtonProps: {
        children: '上一步',
      },
      nextButtonProps: {
        children: nextButtonLabel,
      },
    };
  });

  return (
    <antd.Tour
      open={readyForRender}
      current={safeStepIndex}
      steps={tourSteps}
      zIndex={1250}
      rootClassName="jb-tour-root"
      keyboard={true}
      scrollIntoViewOptions={{ behavior: 'smooth', block: 'center', inline: 'nearest' }}
      onChange={(nextIdx) => props.onChangeStep(nextIdx)}
      onClose={() => props.onCloseTour()}
      onFinish={() => props.onFinishTopic(activeTopic.id)}
      indicatorsRender={(currentIdx, totalCount) => (
        <div className="jb-tour-footer-meta">
          <span className="jb-tour-step-counter">
            {String(currentIdx + 1)} / {String(totalCount)}
          </span>
          <button
            type="button"
            className="jb-tour-hub-link"
            onClick={props.onBackToHub}
          >
            返回引导目录
          </button>
        </div>
      )}
    />
  );
}
