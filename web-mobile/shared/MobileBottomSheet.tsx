/**
 * 积木 AI 独立手机端通用底部滑出抽屉/操作表包装组件：
 * 1. 基于 Ant Design 6 Drawer 统一封装圆角顶部拉手条、标题区、关闭按钮与 iOS 安全区底边距；
 * 2. 供切换 Bot、切换模型、消息快捷菜单与工作区会话行动作菜单等场景复用；
 * 3. 挂载方：web-mobile/views/bots/*、web-mobile/views/workspaces/*。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';

/** 手机端通用底部抽屉属性契约。 */
export interface MobileBottomSheetProps {
  /** 抽屉当前是否打开。 */
  readonly open: boolean;
  /** 抽屉标题文案。 */
  readonly title: string;
  /** 可选副标题或计数补充标签。 */
  readonly subtitle?: string;
  /** 关闭抽屉回调。 */
  readonly onClose: () => void;
  /** 抽屉内部内容子节点。 */
  readonly children: react.ReactNode;
}

/**
 * 渲染带安全区自适应高度的手机端底部滑出抽屉。
 * 挂载方：MobileBotPickers.tsx、MobileBotsView.tsx、MobileWorkspaceTreeView.tsx 等。
 * @param props 开关、标题、副标题、关闭回调与内容区。
 * @returns AntD 底部 Drawer JSX 元素。
 */
export function MobileBottomSheet(props: MobileBottomSheetProps): react.JSX.Element {
  return (
    <antd.Drawer
      placement="bottom"
      open={props.open}
      onClose={props.onClose}
      closable={false}
      height="auto"
      className="jb-m-bottom-sheet"
      styles={{
        body: { padding: 0 },
        wrapper: { height: 'auto', maxHeight: '82vh' },
      }}
    >
      <div className="jb-m-bottom-sheet__inner">
        <div className="jb-m-bottom-sheet__handle" aria-hidden="true" />
        <header className="jb-m-bottom-sheet__head">
          <div className="jb-m-bottom-sheet__titles">
            <h3 className="jb-m-bottom-sheet__title">{props.title}</h3>
            {props.subtitle !== undefined && props.subtitle.length > 0 && (
              <span className="jb-m-bottom-sheet__sub">{props.subtitle}</span>
            )}
          </div>
          <button
            type="button"
            className="jb-m-icon-btn"
            aria-label="关闭抽屉"
            onClick={props.onClose}
          >
            <antdIcons.CloseOutlined />
          </button>
        </header>
        <div className="jb-m-bottom-sheet__body">{props.children}</div>
      </div>
    </antd.Drawer>
  );
}
