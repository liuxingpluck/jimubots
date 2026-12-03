/**
 * 积木 AI 工作区上下文顶栏组件：
 * 展示当前机器人信息、内置「对话流 | 会话地图」零跳页切换开关、当前 20 位会话编号与并发运行计数。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../session-map/MapTypes.ts';

/** 上下文顶栏组件属性。 */
export interface ChatContextBarProps {
  readonly botName: string;                                                 /** 机器人展示名称 */
  readonly botModel: string;                                                /** 默认模型标识 */
  readonly botWorkspace: string;                                            /** 绑定工作区名称 */
  readonly activeSessionId: string;                                         /** 当前主会话 20 位 ID */
  readonly runningCount: number;                                            /** 当前并发运行中路数 */
  readonly workspaceView: mapTypes.WorkspaceViewMode;                       /** 当前视图模式 */
  readonly onChangeView: (input: {
    readonly view: mapTypes.WorkspaceViewMode;
  }) => void;                                                               /** 切换对话流/会话地图回调 */
  readonly onOpenLog: (input: { readonly sessionId: string }) => void;      /** 打开轨迹日志回调 */
  readonly onCopySessionId: (input: { readonly sessionId: string }) => void; /** 复制 20 位 ID 回调 */
}

/**
 * 渲染机器人上下文信息与「对话流 | 会话地图」切换顶栏。
 * @param props 上下文顶栏属性。
 * @returns 顶栏 JSX 元素。
 */
export function ChatContextBar(props: ChatContextBarProps): react.JSX.Element {
  let stateTagColor = 'default';
  let stateTagText = '准备就绪';
  if (props.runningCount > 0) {
    stateTagColor = 'processing';
    stateTagText = `并发运行中 · ${String(props.runningCount)} 路`;
  }
  if (props.runningCount === 0 && props.activeSessionId.length > 0) {
    stateTagColor = 'success';
    stateTagText = '已就绪';
  }

  return (
    <header className="jb-context-bar">
      <div className="jb-context-bar__bot">
        <antdIcons.RobotOutlined style={{ color: 'var(--jb-accent)', fontSize: 16 }} />
        <span className="jb-context-bar__bot-name">{props.botName}</span>
        <span className="jb-mono-chip">{props.botModel}</span>
        <span className="jb-mono-chip">{props.botWorkspace}</span>
      </div>

      <div className="jb-context-bar__switch">
        <antd.Segmented
          size="small"
          value={props.workspaceView}
          options={[
            { label: '对话流', value: 'chat', icon: <antdIcons.MessageOutlined /> },
            { label: '会话地图', value: 'map', icon: <antdIcons.DeploymentUnitOutlined /> },
          ]}
          onChange={(val) => {
            if (val === 'chat' || val === 'map') {
              props.onChangeView({ view: val });
            }
          }}
        />
      </div>

      <div className="jb-context-bar__meta">
        {props.activeSessionId.length > 0 && (
          <antd.Tooltip title="点击查看当前主会话执行轨迹日志">
            <button
              type="button"
              className="jb-mono-chip jb-mono-chip--btn"
              onClick={() => props.onOpenLog({ sessionId: props.activeSessionId })}
            >
              <antdIcons.ProfileOutlined />
              <span>{props.activeSessionId}</span>
            </button>
          </antd.Tooltip>
        )}
        {props.activeSessionId.length > 0 && (
          <antd.Tooltip title="复制 20 位会话 ID">
            <button
              type="button"
              className="jb-mono-chip jb-mono-chip--btn"
              aria-label="复制当前会话 ID"
              onClick={() => props.onCopySessionId({ sessionId: props.activeSessionId })}
            >
              <antdIcons.CopyOutlined />
            </button>
          </antd.Tooltip>
        )}
        {props.activeSessionId.length === 0 && (
          <span className="jb-mono-chip">新会话（首句生成 20 位 ID）</span>
        )}
        <antd.Tag color={stateTagColor} style={{ marginInlineEnd: 0 }}>
          {stateTagText}
        </antd.Tag>
      </div>
    </header>
  );
}
