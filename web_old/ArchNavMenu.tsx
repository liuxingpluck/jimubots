/**
 * 左侧「架构」悬浮子菜单与移动端架构切换条组件（#440）：
 * 1. 聚合「架构画布 / 骨架竖图 / 架构原理」与 1-Click「积木栈（Stack-Doc）」外开入口；
 * 2. 点击「积木栈（Stack-Doc）」在新标签页（或桌面壳原生隔离窗口）打开 `/stack-doc/`，完全保留当前聊天态；
 * 3. 扁平放置在 `web/` 顶层以遵守前端扁平目录约束并帮助 `web/Main.tsx` 瘦身。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as nativeLinks from './NativeLinks.ts';

/** 架构子视图标签枚举。 */
export type ArchSubTabKey = 'causal' | 'skeleton' | 'tutorial';

/** 桌面端左侧「架构」悬浮浮层菜单属性。 */
export interface ArchFlyoutMenuProps {
  readonly isActive: boolean;                           /** 当前主模式是否处于架构视图 */
  readonly archSubTab: ArchSubTabKey;                   /** 当前激活的架构子视图 */
  readonly onSelectSubTab: (next: ArchSubTabKey) => void; /** 切换架构子视图回调 */
  readonly onCloseMenu: () => void;                     /** 关闭浮层菜单回调 */
}

/** 移动端紧凑顶部架构子视图切换条属性。 */
export interface ArchMobileSwitchProps {
  readonly archSubTab: ArchSubTabKey;                   /** 当前激活的架构子视图 */
  readonly onSelectSubTab: (next: ArchSubTabKey) => void; /** 切换架构子视图回调 */
}

/**
 * 渲染桌面端左侧图标轨「架构」悬浮菜单（架构画布 / 骨架竖图 / 架构原理 / 积木栈（Stack-Doc））。
 * @param props 菜单状态与回调属性。
 * @returns 浮层菜单 DOM 节点。
 */
export function ArchFlyoutMenu(props: ArchFlyoutMenuProps): react.ReactElement {
  return (
    <div className="jb-arch-flyout" role="menu" aria-label="架构子菜单">
      <div className="jb-arch-flyout__head">架构</div>
      <button
        type="button"
        role="menuitem"
        className="jb-arch-flyout__item"
        data-active={props.isActive && props.archSubTab === 'causal'}
        onClick={() => {
          props.onSelectSubTab('causal');
          props.onCloseMenu();
        }}
      >
        <antdIcons.ApartmentOutlined />
        <span>架构画布</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="jb-arch-flyout__item"
        data-active={props.isActive && props.archSubTab === 'skeleton'}
        onClick={() => {
          props.onSelectSubTab('skeleton');
          props.onCloseMenu();
        }}
      >
        <antdIcons.BranchesOutlined />
        <span>骨架竖图</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="jb-arch-flyout__item"
        data-active={props.isActive && props.archSubTab === 'tutorial'}
        onClick={() => {
          props.onSelectSubTab('tutorial');
          props.onCloseMenu();
        }}
      >
        <antdIcons.ReadOutlined />
        <span>架构原理</span>
      </button>
      <div className="jb-arch-flyout__divider" role="separator" />
      <antd.Tooltip title={nativeLinks.STACK_DOC_MENU_TOOLTIP} placement="right">
        <button
          type="button"
          role="menuitem"
          className="jb-arch-flyout__item jb-arch-flyout__item--external"
          title={nativeLinks.STACK_DOC_MENU_TOOLTIP}
          aria-label={nativeLinks.STACK_DOC_MENU_LABEL}
          onClick={() => {
            nativeLinks.openStackDocPage();
            props.onCloseMenu();
          }}
        >
          <antdIcons.DeploymentUnitOutlined />
          <span className="jb-arch-flyout__item-label">{nativeLinks.STACK_DOC_MENU_LABEL}</span>
          <antdIcons.ExportOutlined className="jb-arch-flyout__ext-icon" aria-hidden="true" />
        </button>
      </antd.Tooltip>
    </div>
  );
}

/**
 * 渲染移动端紧凑顶部架构子视图切换条（含一键打开积木栈入口）。
 * @param props 当前子视图与切换回调。
 * @returns 移动端切换条 DOM 节点。
 */
export function ArchMobileSwitch(props: ArchMobileSwitchProps): react.ReactElement {
  return (
    <div className="jb-arch-mobile-switch" role="tablist" aria-label="架构子视图切换">
      <button
        type="button"
        role="tab"
        aria-selected={props.archSubTab === 'causal'}
        data-active={props.archSubTab === 'causal'}
        className="jb-arch-mobile-switch__btn"
        onClick={() => props.onSelectSubTab('causal')}
      >
        <antdIcons.ApartmentOutlined />
        <span>架构画布</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={props.archSubTab === 'skeleton'}
        data-active={props.archSubTab === 'skeleton'}
        className="jb-arch-mobile-switch__btn"
        onClick={() => props.onSelectSubTab('skeleton')}
      >
        <antdIcons.BranchesOutlined />
        <span>骨架竖图</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={props.archSubTab === 'tutorial'}
        data-active={props.archSubTab === 'tutorial'}
        className="jb-arch-mobile-switch__btn"
        onClick={() => props.onSelectSubTab('tutorial')}
      >
        <antdIcons.ReadOutlined />
        <span>架构原理</span>
      </button>
      <button
        type="button"
        className="jb-arch-mobile-switch__btn jb-arch-mobile-switch__btn--ext"
        title={nativeLinks.STACK_DOC_MENU_TOOLTIP}
        onClick={() => nativeLinks.openStackDocPage()}
      >
        <antdIcons.DeploymentUnitOutlined />
        <span>积木栈</span>
        <antdIcons.ExportOutlined aria-hidden="true" />
      </button>
    </div>
  );
}
