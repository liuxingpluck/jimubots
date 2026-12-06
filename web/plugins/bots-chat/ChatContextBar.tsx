/**
 * 积木 AI 工作区上下文顶栏组件：
 * 清爽展示可点击管理配置的「机器人头像 + 名称」触发区、工作区标签、
 * 工具清单 Popover、对话流/会话地图切换及运行态徽章。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as toolsPopover from './ToolsCatalogPopover.tsx';

/** 上下文顶栏组件属性。 */
export interface ChatContextBarProps {
  /** 当前选中机器人 ID。 */
  readonly botId: string;
  /** 机器人展示名称。 */
  readonly botName: string;
  /** 绑定工作区名称。 */
  readonly botWorkspace: string;
  /** 全部已注册工具清单。 */
  readonly tools: readonly types.ToolCatalogEntry[];
  /** 当前并发运行中路数。 */
  readonly runningCount: number;
  /** 当前视图模式（对话流 chat / 会话地图 map）。 */
  readonly workspaceView: mapTypes.WorkspaceViewMode;
  /** 右侧机器人专属管理面板是否展开。 */
  readonly configOpen?: boolean;
  /** 点击机器人头像/名称切换右侧专属管理面板回调。 */
  readonly onToggleConfig?: () => void;
  /** 切换对话流/会话地图回调。 */
  readonly onChangeView: (input: {
    /** 目标工作区视图模式。 */
    readonly view: mapTypes.WorkspaceViewMode;
  }) => void;
}

/**
 * 渲染机器人上下文信息（工具清单 + 视图切换 + 简洁运行态徽章）顶栏。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 * @param props 上下文顶栏属性。
 * @returns 顶栏 JSX 元素。
 */
export function ChatContextBar(props: ChatContextBarProps): react.JSX.Element {

  //==========================================================
  //  1. 映射机器人运行态徽章与头像首字
  //==========================================================
  let stateTagColor = 'default';
  let stateTagText = '准备就绪';
  if (props.runningCount > 0) {
    stateTagColor = 'processing';
    stateTagText = `运行中 ${String(props.runningCount)} 路`;
  }
  if (props.runningCount === 0 && props.botId.length > 0) {
    stateTagColor = 'success';
    stateTagText = '已就绪';
  }

  //==========================================================
  //  2. 渲染顶栏机器人管理触发入口、工具控件与视图切换分段器
  //==========================================================
  const initialChar = props.botName.trim().slice(0, 1);
  let avatarChar = '机';
  if (initialChar.length > 0) {
    avatarChar = initialChar;
  }

  return (
    <header className="jb-context-bar">
      <div className="jb-context-bar__bot">
        <antd.Tooltip title="点击管理机器人配置与定时任务">
          <button
            type="button"
            className="jb-context-bar__bot-trigger"
            data-active={props.configOpen === true}
            disabled={props.botId.length === 0}
            aria-expanded={props.configOpen === true}
            aria-label={`管理 ${props.botName} 配置与定时任务`}
            onClick={() => {
              if (props.onToggleConfig !== undefined) {
                props.onToggleConfig();
              }
            }}
          >
            <span className="jb-context-bar__avatar" aria-hidden="true">
              {avatarChar}
            </span>
            <span className="jb-context-bar__bot-name">{props.botName}</span>
            <antdIcons.SlidersOutlined className="jb-context-bar__trigger-icon" />
          </button>
        </antd.Tooltip>
        <span className="jb-mono-chip">{props.botWorkspace}</span>
        <toolsPopover.ToolsCatalogPopover tools={props.tools} />
      </div>

      <div className="jb-context-bar__switch">
        <antd.Segmented
          size="small"
          value={props.workspaceView}
          options={[
            { label: '对话 (Chat)', value: 'chat', icon: <antdIcons.MessageOutlined /> },
            { label: '思考网', value: 'map', icon: <antdIcons.DeploymentUnitOutlined /> },
          ]}
          onChange={(val) => {
            if (val === 'chat' || val === 'map') {
              props.onChangeView({ view: val });
            }
          }}
        />
      </div>

      <div className="jb-context-bar__meta">
        <antd.Tag color={stateTagColor} className="jb-tag-tight">
          {stateTagText}
        </antd.Tag>
      </div>
    </header>
  );
}
