/**
 * 积木 AI 「工作清单 / 工作台」三栏主视图容器组件（ChecklistView）：
 * 1. 左侧可拖宽筛选栏（180~380px 持久化宽度，移动端自动降级为 antd.Drawer）；
 * 2. 中间弹性工作台任务卡片流与快建栏（ChecklistBoard）；
 * 3. 右侧可拖宽任务详情编辑面板（ChecklistDetailPane，选中任务时展开、可随时关闭）。
 * 挂载方：web/App.tsx（顶部导航切换至「工作清单」时原生平级渲染，零 iframe）。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as checklistStoreMod from '../../stores/ChecklistStore.ts';
import * as deepLinkUtils from '../../utils/DeepLinkUtils.ts';
import * as boardComp from './ChecklistBoard.tsx';
import * as detailPaneComp from './ChecklistDetailPane.tsx';
import * as sidebarComp from './ChecklistSidebar.tsx';

/** 左侧工作清单筛选栏宽度持久化存储键名。 */
const CHECKLIST_SIDEBAR_STORAGE_KEY = 'jb:checklist:sidebar-width';

/** 左侧工作清单筛选栏默认与双击还原像素宽度。 */
const CHECKLIST_SIDEBAR_DEFAULT_WIDTH = 256;

/** 左侧工作清单筛选栏最小拖拽像素宽度。 */
const CHECKLIST_SIDEBAR_MIN_WIDTH = 180;

/** 左侧工作清单筛选栏最大拖拽像素宽度。 */
const CHECKLIST_SIDEBAR_MAX_WIDTH = 380;

/** 工作清单主视图组件属性契约。 */
export interface ChecklistViewProps {
  /** 窄屏移动端下左侧筛选栏抽屉是否处于打开状态。 */
  readonly mobileSidebarOpen: boolean;
  /** 关闭移动端筛选抽屉的回调方法。 */
  readonly onCloseMobileSidebar: () => void;
}

/**
 * 渲染工作清单原生三栏可拖宽工作台视图。
 * 挂载方：web/App.tsx。
 * @param props 移动端抽屉开关与关闭回调。
 * @returns 工作清单三栏布局 JSX 元素。
 */
export function ChecklistView(props: ChecklistViewProps): react.JSX.Element {

  //==========================================================
  //  1. 绑定左侧筛选栏可拖宽控制与全量任务状态
  //==========================================================
  /** 左侧筛选栏拖拽改宽控制句柄（180~380px，带持久化）。 */
  const sidebarResize = paneResize.usePaneResize({
    storageKey: CHECKLIST_SIDEBAR_STORAGE_KEY,
    defaultWidth: CHECKLIST_SIDEBAR_DEFAULT_WIDTH,
    minWidth: CHECKLIST_SIDEBAR_MIN_WIDTH,
    getMaxWidth: () => CHECKLIST_SIDEBAR_MAX_WIDTH,
    edge: 'right',
  });

  /** 全量任务条目数组。 */
  const items = checklistStoreMod.useChecklistStore((state) => state.items);
  /** 当前选中的任务唯一标识。 */
  const selectedItemId = checklistStoreMod.useChecklistStore((state) => state.selectedItemId);
  /** 选中指定任务展开详情面板动作。 */
  const selectItem = checklistStoreMod.useChecklistStore((state) => state.selectItem);
  /** 收起任务详情面板动作。 */
  const closeDetail = checklistStoreMod.useChecklistStore((state) => state.closeDetail);
  /** 拉取工作清单全量任务动作。 */
  const loadItems = checklistStoreMod.useChecklistStore((state) => state.loadItems);

  /** 记录上一次已同步的选中任务 ID（防止冷启动 URL 带 ?item=... 时在首帧被空态覆盖）。 */
  const prevSyncedIdRef = react.useRef<string>(selectedItemId);

  //==========================================================
  //  2. 进入工作清单视图时自动拉取同步任务并双向联动 URL 深度直达参数
  //==========================================================
  react.useEffect(() => {
    const hasCache = checklistStoreMod.useChecklistStore.getState().lastLoadedAt > 0;
    void loadItems({ silent: hasCache });
  }, [loadItems]);

  react.useEffect(() => {
    const applyDeepLinkFromUrl = (): void => {
      const link = deepLinkUtils.readDeepLinkFromSearch();
      if (link.nav !== undefined && link.nav !== 'checklist') return;

      if (link.item !== undefined && link.item.length > 0) {
        selectItem({ itemId: link.item });
        return;
      }
      if (link.nav === 'checklist' && link.item === undefined) {
        closeDetail();
      }
    };
    applyDeepLinkFromUrl();

    const onUrlChange = (): void => applyDeepLinkFromUrl();
    window.addEventListener(deepLinkUtils.DEEP_LINK_EVENT, onUrlChange);
    window.addEventListener('popstate', onUrlChange);
    return () => {
      window.removeEventListener(deepLinkUtils.DEEP_LINK_EVENT, onUrlChange);
      window.removeEventListener('popstate', onUrlChange);
    };
  }, [selectItem, closeDetail]);

  react.useEffect(() => {
    const prevId = prevSyncedIdRef.current;
    prevSyncedIdRef.current = selectedItemId;
    if (prevId === selectedItemId && selectedItemId.length === 0) {
      const pendingUrl = deepLinkUtils.readDeepLinkFromSearch();
      if (pendingUrl.item !== undefined && pendingUrl.item.length > 0) return;
    }
    deepLinkUtils.syncDeepLinkToUrl({ nav: 'checklist', item: selectedItemId });
  }, [selectedItemId]);

  /** 当前选中的完整任务对象（未命中时右侧面板保持收起）。 */
  const selectedItem = react.useMemo(() => {
    if (selectedItemId.length === 0) return undefined;

    return items.find((item) => item.id === selectedItemId);
  }, [items, selectedItemId]);

  /** 左侧筛选栏容器动态类名。 */
  let sidebarClass = 'jb-sidebar jb-chk-sidebar';
  /** 左侧筛选栏右缘拖拽把手动态类名。 */
  let sidebarResizerClass = 'jb-pane-resizer jb-pane-resizer--right';
  if (sidebarResize.isResizing) {
    sidebarClass += ' is-resizing';
    sidebarResizerClass += ' is-active';
  }

  return (
    <div className="jb-workspace jb-chk-workspace">
      <aside
        className={sidebarClass}
        style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }}
        aria-label="工作清单筛选侧边栏"
      >
        <sidebarComp.ChecklistSidebar />
        <div
          className={sidebarResizerClass}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整工作清单筛选栏宽度（双击恢复默认）"
          title="拖动调整筛选栏宽度，双击恢复默认"
          onPointerDown={sidebarResize.handlePointerDown}
          onDoubleClick={sidebarResize.handleResetWidth}
        />
      </aside>

      <antd.Drawer
        title="工作清单筛选"
        placement="left"
        size={280}
        open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
        <sidebarComp.ChecklistSidebar onAfterSelectFilter={props.onCloseMobileSidebar} />
      </antd.Drawer>

      {selectedItem === undefined && <boardComp.ChecklistBoard />}

      {selectedItem !== undefined && <detailPaneComp.ChecklistDetailPane item={selectedItem} />}
    </div>
  );
}

/*
 * 【首版极简边界说明与后续可选演进提醒】
 * 1. 本版本刻意砍掉重型富文本编辑器、8 类可视化块、独立令牌权限隔离、多 AI 抢标占坑锁与软删回收站；
 * 2. 后续如需增强可平滑演进：子任务树形展开（parentId）、拖拽调整卡片顺序（sortOrder）、剪贴板图片上传与增量轮询自动刷新。
 */
