/**
 * CTList（内容任务清单）页面内聚光灯教程引导组件（ChecklistGuide）：
 * - 零外部依赖、纯 React 实现，自动适配深色/浅色主题；
 * - 9 步引导覆盖最左侧虚拟目录与标签筛选栏、快速新建、固有排序子任务树、拖拽分栏、账号身份、顶部单行标签栏、多类型块与双链跳转、顶部块操作栏与项目进度；
 * - 实时读取 `[data-tour="..."]` 真实 DOM 锚点坐标（锚点折叠或不可见时顺滑降级到备用锚点或居中展示），支持键盘 Escape/ArrowLeft/ArrowRight。
 */
import * as React from 'react';
import * as reactDom from 'react-dom';

/** 聚光灯引导步骤定义。 */
interface GuideStepSpec {
  readonly target: string;           /** 目标元素的 data-tour 属性值 */
  readonly fallbackTarget?: string;  /** 主锚点折叠/隐藏时的顺滑降级锚点 */
  readonly title: string;            /** 步骤标题 */
  readonly description: string;      /** 步骤详细操作说明 */
}

/** 聚光灯目标区域几何矩形。 */
interface SpotlightRect {
  readonly top: number;      /** 顶边距（px） */
  readonly left: number;     /** 左边距（px） */
  readonly width: number;    /** 区域宽度（px） */
  readonly height: number;   /** 区域高度（px） */
}

/** 引导弹窗定位结果。 */
interface CardPlacement {
  readonly top: number;      /** 卡片顶部偏移（px） */
  readonly left: number;     /** 卡片左侧偏移（px） */
  readonly width: number;    /** 卡片宽度（px） */
}

/** 聚光灯引导组件属性。 */
export interface ChecklistGuideProps {
  readonly open: boolean;        /** 是否展示引导 */
  readonly onClose: () => void;  /** 关闭或完成引导回调 */
}

/** 聚光灯四周留白像素。 */
const SPOTLIGHT_PADDING_PX = 6;

/** 引导卡片与目标框之间的间距像素。 */
const CARD_GAP_PX = 14;

/** 引导卡片视口边缘安全留白像素。 */
const VIEWPORT_MARGIN_PX = 12;

/** 引导卡片标准宽度像素。 */
const CARD_MAX_WIDTH_PX = 356;

/** 引导卡片预估高度（用于初始定位防溢出，挂载后按真实高度微调）。 */
const CARD_ESTIMATED_HEIGHT_PX = 216;

/** 9 步详细聚光灯引导配置。 */
const CHECKLIST_GUIDE_STEPS: readonly GuideStepSpec[] = [
  {
    target: 'chk-nav-rail',
    fallbackTarget: 'chk-nav-toggle',
    title: '三栏虚拟目录与标签筛选',
    description: 'CTList（内容任务清单）最左侧提供实时关键词搜索、6 大内置虚拟目录（待办、AI 可认领、AI 进行中、最近 24 小时等）、可持久化的自定义常用视图与全量标签多选 AND 筛选云；随时点击「☰ 视图」按钮可一键折叠切回两栏或展开三栏。',
  },
  {
    target: 'chk-quick-create',
    title: '快速新建任务',
    description: '在这里输入新任务标题，按回车即可立刻创建并自动选中，开启下一项协作记录。',
  },
  {
    target: 'chk-list',
    title: '中间任务树、智能筛选上下文与拖拽调序',
    description: '列表按固有顺序稳定排列（勾选完成不再沉底跳位）；筛选激活时自动保留命中节点的祖先路径并临时展开，绝不迷路；右侧同步展示多 AI 占坑锁 🔒 徽标；全部视图下支持三区拖拽上下调序与拖入成为子任务。',
  },
  {
    target: 'chk-splitter',
    title: '左右分栏拖拽调宽',
    description: '按住中间分隔线左右拖拽可自由调节左栏宽度（200~640px），双击分隔线立即复位默认宽度，并自动持久化记忆。',
  },
  {
    target: 'chk-account',
    title: '账号与 AI 协同令牌',
    description: '已自动接通 /api/auth/me，新建块时自动署你的显示名称；点击此处可查看账号、修改显示名、在菜单内签发独立「AI 协同令牌」接入外部 AI 实例，或退出切换账号。',
  },
  {
    target: 'chk-tags-row',
    title: '顶部单行标签栏',
    description: '单行横向排布：左侧固定输入框输入标签回车立即添加，右侧一行展示所有已有 #标签 胶囊，点击胶囊上的 × 即可随时删除。',
  },
  {
    target: 'chk-cells-stage',
    title: '一信息多视角、块标题与动态吸顶目录',
    description: '全类型块统一支持在块头原地添加/编辑块标题；同一块点右上角「+ 视角」可挂载多种形态，设为默认（★）的视角永远动态排在最左第一位；向下滚动长内容时顶部自动出现「吸顶活动块标题栏」，支持展开本页块目录一键直达、原地切视角与回到块顶。',
  },
  {
    target: 'chk-block-toolbar',
    title: '顶部多类型块工具栏',
    description: '位于标签栏正下方、清晰不遮挡正文：左侧一键新建「+ 文本块」「+ 图片块」「+ 清单块」「+ 表格块」「+ 架构图解」「+ 画布块」「+ 导图块」，右侧实时查看总块数并支持一键直达「↑ 顶部 / ↓ 底部」。',
  },
  {
    target: 'chk-sidebar-header',
    title: '项目进度与后台无感热同步',
    description: 'CTList（内容任务清单）左侧已整理完整的阶段任务树，已完成的里程碑已打勾；页面每 10 秒自动静默同步后台最新改动（不丢选中项、不重置滚动与折叠），也可随时点顶栏 ↻ 按钮立即手动拉取最新数据。',
  },
];

/**
 * 查找当前步骤对应的真实 DOM 锚点并返回带留白的聚光灯矩形（不可见时返回 null）。
 * @param tourKey 目标元素的 data-tour 标识。
 * @returns 聚光灯矩形或 null。
 */
function measureAnchorSpotlight(tourKey: string): SpotlightRect | null {
  const anchorNode = document.querySelector(`[data-tour="${tourKey}"]`);
  if (anchorNode === null) return null;

  const rawRect = anchorNode.getBoundingClientRect();
  if (rawRect.width <= 0 || rawRect.height <= 0) return null;

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const paddedTop = Math.max(0, rawRect.top - SPOTLIGHT_PADDING_PX);
  const paddedLeft = Math.max(0, rawRect.left - SPOTLIGHT_PADDING_PX);
  const paddedRight = Math.min(viewportWidth, rawRect.right + SPOTLIGHT_PADDING_PX);
  const paddedBottom = Math.min(viewportHeight, rawRect.bottom + SPOTLIGHT_PADDING_PX);
  const finalWidth = Math.max(0, paddedRight - paddedLeft);
  const finalHeight = Math.max(0, paddedBottom - paddedTop);
  if (finalWidth <= 0 || finalHeight <= 0) return null;

  return {
    top: paddedTop,
    left: paddedLeft,
    width: finalWidth,
    height: finalHeight,
  };
}

/**
 * 将数值夹逼在最小与最大边界之间。
 * @param rawValue 原始值。
 * @param minBound 最小边界。
 * @param maxBound 最大边界。
 * @returns 夹逼后的整数值。
 */
function clampRange(rawValue: number, minBound: number, maxBound: number): number {
  if (maxBound < minBound) return minBound;

  return Math.max(minBound, Math.min(maxBound, Math.round(rawValue)));
}

/**
 * 计算防溢出的引导说明卡片绝对坐标（优先目标下方 → 上方 → 右侧 → 左侧 → 视口居中）。
 * @param spotlightRect 目标聚光灯矩形（无锚点时为 null）。
 * @param cardHeight 卡片实测或预估高度。
 * @returns 卡片定位与宽度。
 */
function computeGuideCardPlacement(
  spotlightRect: SpotlightRect | null,
  cardHeight: number,
): CardPlacement {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const cardWidth = Math.min(CARD_MAX_WIDTH_PX, Math.max(240, viewportWidth - VIEWPORT_MARGIN_PX * 2));
  const safeHeight = Math.max(140, Math.min(cardHeight, viewportHeight - VIEWPORT_MARGIN_PX * 2));

  const maxLeft = viewportWidth - cardWidth - VIEWPORT_MARGIN_PX;
  const maxTop = viewportHeight - safeHeight - VIEWPORT_MARGIN_PX;

  if (spotlightRect === null) {
    return {
      top: clampRange((viewportHeight - safeHeight) / 2, VIEWPORT_MARGIN_PX, maxTop),
      left: clampRange((viewportWidth - cardWidth) / 2, VIEWPORT_MARGIN_PX, maxLeft),
      width: cardWidth,
    };
  }
  const spaceBelow = viewportHeight - (spotlightRect.top + spotlightRect.height) - VIEWPORT_MARGIN_PX;
  const spaceAbove = spotlightRect.top - VIEWPORT_MARGIN_PX;
  const spaceRight = viewportWidth - (spotlightRect.left + spotlightRect.width) - VIEWPORT_MARGIN_PX;
  const spaceLeft = spotlightRect.left - VIEWPORT_MARGIN_PX;

  //M 1. 优先放在目标右侧（针对纵向较高的左侧列表或分隔线体验最佳）。
  const isTallSidebarTarget = spotlightRect.height > viewportHeight * 0.45;
  if (isTallSidebarTarget && spaceRight >= cardWidth + CARD_GAP_PX) {
    return {
      top: clampRange(spotlightRect.top + 28, VIEWPORT_MARGIN_PX, maxTop),
      left: clampRange(spotlightRect.left + spotlightRect.width + CARD_GAP_PX, VIEWPORT_MARGIN_PX, maxLeft),
      width: cardWidth,
    };
  }

  //M 2. 尝试放在目标下方。
  if (spaceBelow >= safeHeight + CARD_GAP_PX) {
    return {
      top: clampRange(spotlightRect.top + spotlightRect.height + CARD_GAP_PX, VIEWPORT_MARGIN_PX, maxTop),
      left: clampRange(spotlightRect.left, VIEWPORT_MARGIN_PX, maxLeft),
      width: cardWidth,
    };
  }

  //M 3. 尝试放在目标上方。
  if (spaceAbove >= safeHeight + CARD_GAP_PX) {
    return {
      top: clampRange(spotlightRect.top - safeHeight - CARD_GAP_PX, VIEWPORT_MARGIN_PX, maxTop),
      left: clampRange(spotlightRect.left, VIEWPORT_MARGIN_PX, maxLeft),
      width: cardWidth,
    };
  }

  //M 4. 尝试放在目标右侧。
  if (spaceRight >= cardWidth + CARD_GAP_PX) {
    return {
      top: clampRange(spotlightRect.top, VIEWPORT_MARGIN_PX, maxTop),
      left: clampRange(spotlightRect.left + spotlightRect.width + CARD_GAP_PX, VIEWPORT_MARGIN_PX, maxLeft),
      width: cardWidth,
    };
  }

  //M 5. 尝试放在目标左侧。
  if (spaceLeft >= cardWidth + CARD_GAP_PX) {
    return {
      top: clampRange(spotlightRect.top, VIEWPORT_MARGIN_PX, maxTop),
      left: clampRange(spotlightRect.left - cardWidth - CARD_GAP_PX, VIEWPORT_MARGIN_PX, maxLeft),
      width: cardWidth,
    };
  }

  //M 6. 兜底居中展示，绝不溢出视口。
  return {
    top: clampRange((viewportHeight - safeHeight) / 2, VIEWPORT_MARGIN_PX, maxTop),
    left: clampRange((viewportWidth - cardWidth) / 2, VIEWPORT_MARGIN_PX, maxLeft),
    width: cardWidth,
  };
}

/**
 * CTList（内容任务清单）9 步聚光灯引导浮层组件。
 * @param props 引导开关与关闭回调。
 * @returns Portal 浮层或 null。
 */
export function ChecklistGuide(props: ChecklistGuideProps): React.JSX.Element | null {
  const [stepIndex, setStepIndex] = React.useState<number>(0);
  const [spotlightRect, setSpotlightRect] = React.useState<SpotlightRect | null>(null);
  const [cardHeight, setCardHeight] = React.useState<number>(CARD_ESTIMATED_HEIGHT_PX);
  const cardRef = React.useRef<HTMLDivElement | null>(null);

  const totalSteps = CHECKLIST_GUIDE_STEPS.length;
  const activeStep = CHECKLIST_GUIDE_STEPS[stepIndex] ?? CHECKLIST_GUIDE_STEPS[0];

  //M 每次重新打开引导时复位到第 1 步。
  React.useEffect(() => {
    if (props.open) {
      setStepIndex(0);
    }
  }, [props.open]);

  //M 同步测量目标 DOM 锚点位置（主锚点折叠不可见时自动降级到 fallbackTarget），并监听缩放与滚动实时贴合。
  React.useLayoutEffect(() => {
    if (!props.open || activeStep === undefined) return;

    const refreshSpotlight = (): void => {
      let measured = measureAnchorSpotlight(activeStep.target);
      if (measured === null && activeStep.fallbackTarget !== undefined) {
        measured = measureAnchorSpotlight(activeStep.fallbackTarget);
      }
      setSpotlightRect(measured);
    };

    refreshSpotlight();
    const rafId = window.requestAnimationFrame(refreshSpotlight);
    window.addEventListener('resize', refreshSpotlight);
    window.addEventListener('scroll', refreshSpotlight, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', refreshSpotlight);
      window.removeEventListener('scroll', refreshSpotlight, true);
    };
  }, [props.open, activeStep]);

  //M 读取引导卡片真实渲染高度，确保上下左右防溢出精准无截断。
  React.useLayoutEffect(() => {
    if (!props.open) return;
    const cardElement = cardRef.current;
    if (cardElement === null) return;

    const measuredHeight = Math.ceil(cardElement.getBoundingClientRect().height);
    if (measuredHeight > 0 && Math.abs(measuredHeight - cardHeight) > 2) {
      setCardHeight(measuredHeight);
    }
  }, [props.open, stepIndex, cardHeight]);

  //M 绑定 Escape / ArrowLeft / ArrowRight 快捷键盘控制。
  React.useEffect(() => {
    if (!props.open) return;

    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key === 'Escape') {
        keyboardEvent.preventDefault();
        props.onClose();
        return;
      }
      if (keyboardEvent.key === 'ArrowLeft') {
        keyboardEvent.preventDefault();
        setStepIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      if (keyboardEvent.key === 'ArrowRight') {
        keyboardEvent.preventDefault();
        if (stepIndex >= totalSteps - 1) {
          props.onClose();
          return;
        }
        setStepIndex((prev) => Math.min(totalSteps - 1, prev + 1));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [props.open, props.onClose, stepIndex, totalSteps]);

  if (!props.open || activeStep === undefined) return null;

  const placement = computeGuideCardPlacement(spotlightRect, cardHeight);
  const isFirstStep = stepIndex === 0;
  const isLastStep = stepIndex >= totalSteps - 1;

  /** 点击上一步。 */
  const handlePrev = (): void => {
    setStepIndex((prev) => Math.max(0, prev - 1));
  };

  /** 点击下一步或完成。 */
  const handleNext = (): void => {
    if (isLastStep) {
      props.onClose();
      return;
    }
    setStepIndex((prev) => Math.min(totalSteps - 1, prev + 1));
  };

  let nextButtonLabel = '下一步';
  if (isLastStep) {
    nextButtonLabel = '完成';
  }

  const guideLayer = (
    <div className="chk-guide-root" role="dialog" aria-modal="true" aria-label="CTList（内容任务清单）使用引导">
      {spotlightRect === null && (
        <div className="chk-guide-scrim-full" onClick={props.onClose} />
      )}

      {spotlightRect !== null && (
        <>
          <div
            className="chk-guide-scrim"
            style={{ top: 0, left: 0, right: 0, height: `${String(spotlightRect.top)}px` }}
            onClick={props.onClose}
          />
          <div
            className="chk-guide-scrim"
            style={{
              top: `${String(spotlightRect.top + spotlightRect.height)}px`,
              left: 0,
              right: 0,
              bottom: 0,
            }}
            onClick={props.onClose}
          />
          <div
            className="chk-guide-scrim"
            style={{
              top: `${String(spotlightRect.top)}px`,
              left: 0,
              width: `${String(spotlightRect.left)}px`,
              height: `${String(spotlightRect.height)}px`,
            }}
            onClick={props.onClose}
          />
          <div
            className="chk-guide-scrim"
            style={{
              top: `${String(spotlightRect.top)}px`,
              left: `${String(spotlightRect.left + spotlightRect.width)}px`,
              right: 0,
              height: `${String(spotlightRect.height)}px`,
            }}
            onClick={props.onClose}
          />
          <div
            className="chk-guide-ring"
            style={{
              top: `${String(spotlightRect.top)}px`,
              left: `${String(spotlightRect.left)}px`,
              width: `${String(spotlightRect.width)}px`,
              height: `${String(spotlightRect.height)}px`,
            }}
          />
        </>
      )}

      <div
        ref={cardRef}
        className="chk-guide-card"
        style={{
          top: `${String(placement.top)}px`,
          left: `${String(placement.left)}px`,
          width: `${String(placement.width)}px`,
        }}
      >
        <div className="chk-guide-head">
          <span className="chk-guide-step-badge">
            {stepIndex + 1} / {totalSteps}
          </span>
          <button
            type="button"
            className="chk-guide-skip-btn"
            onClick={props.onClose}
          >
            跳过
          </button>
        </div>
        <h3 className="chk-guide-title">{activeStep.title}</h3>
        <p className="chk-guide-desc">{activeStep.description}</p>
        <div className="chk-guide-footer">
          <span className="chk-guide-kbd-hint">← / → 切换 · Esc 退出</span>
          <div className="chk-guide-nav">
            <button
              type="button"
              className="chk-guide-btn"
              disabled={isFirstStep}
              onClick={handlePrev}
            >
              上一步
            </button>
            <button
              type="button"
              className="chk-guide-btn is-primary"
              onClick={handleNext}
            >
              {nextButtonLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return reactDom.createPortal(guideLayer, document.body);
}
