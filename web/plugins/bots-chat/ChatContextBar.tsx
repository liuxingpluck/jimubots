/**
 * 积木 AI 工作区上下文顶栏组件：
 * 清爽展示机器人名称、可搜索模型下拉选择器、工作区标签、工具清单 Popover、对话流/会话地图切换及运行态徽章。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import type * as mapTypes from '../session-map/MapTypes.ts';
import * as toolsPopover from './ToolsCatalogPopover.tsx';

/** 上下文顶栏组件属性。 */
export interface ChatContextBarProps {
  readonly botId: string;                                                /** 当前选中机器人 ID */
  readonly botName: string;                                              /** 机器人展示名称 */
  readonly botWorkspace: string;                                         /** 绑定工作区名称 */
  readonly selectedModel: string;                                        /** 当前选定模型标识 */
  readonly defaultBotModel: string;                                      /** 当前机器人默认配置模型 */
  readonly models: readonly types.ModelOptionItem[];                     /** 全部可用脱敏模型选项 */
  readonly tools: readonly types.ToolCatalogEntry[];                     /** 全部已注册工具清单 */
  readonly runningCount: number;                                         /** 当前并发运行中路数 */
  readonly workspaceView: mapTypes.WorkspaceViewMode;                    /** 当前视图模式 */
  readonly onChangeModel: (input: { readonly model: string }) => void;   /** 切换当前机器人选定模型回调 */
  readonly onChangeView: (input: {
    readonly view: mapTypes.WorkspaceViewMode;
  }) => void;                                                            /** 切换对话流/会话地图回调 */
}

/**
 * 构造 Ant Design Select 可搜索模型选项列表（确保默认模型与已选模型始终可显示）。
 * @param input 模型清单、机器人默认模型与当前选定模型。
 * @returns 去重后的下拉选项数组。
 */
function buildModelSelectOptions(input: {
  readonly models: readonly types.ModelOptionItem[];
  readonly defaultBotModel: string;
  readonly selectedModel: string;
}): Array<{ readonly value: string; readonly label: string }> {
  const options: Array<{ readonly value: string; readonly label: string }> = [];
  const seen = new Set<string>();
  const addCandidate = (modelId: string): void => {
    const clean = modelId.trim();
    if (clean.length === 0 || seen.has(clean)) return;

    seen.add(clean);
    options.push({ value: clean, label: clean });
  };

  addCandidate(input.selectedModel);
  addCandidate(input.defaultBotModel);
  for (const item of input.models) {
    addCandidate(item.id);
  }
  return options;
}

/**
 * 渲染机器人上下文信息（可搜索模型下拉框 + 工具清单 + 视图切换 + 简洁运行态徽章）顶栏。
 * @param props 上下文顶栏属性。
 * @returns 顶栏 JSX 元素。
 */
export function ChatContextBar(props: ChatContextBarProps): react.JSX.Element {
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

  const modelOptions = react.useMemo(() => {
    return buildModelSelectOptions({
      models: props.models,
      defaultBotModel: props.defaultBotModel,
      selectedModel: props.selectedModel,
    });
  }, [props.models, props.defaultBotModel, props.selectedModel]);

  let selectValue: string | undefined;
  if (props.selectedModel.trim().length > 0) {
    selectValue = props.selectedModel.trim();
  }

  return (
    <header className="jb-context-bar">
      <div className="jb-context-bar__bot">
        <antdIcons.RobotOutlined style={{ color: 'var(--jb-accent)', fontSize: 16 }} />
        <span className="jb-context-bar__bot-name">{props.botName}</span>
        <antd.Select
          size="small"
          showSearch={{ optionFilterProp: 'label' }}
          popupMatchSelectWidth={false}
          className="jb-context-bar__model-select"
          placeholder="选择模型"
          aria-label="选择当前对话模型"
          value={selectValue}
          disabled={props.botId.length === 0 || modelOptions.length === 0}
          options={modelOptions}
          onChange={(val) => {
            if (typeof val === 'string' && val.trim().length > 0) {
              props.onChangeModel({ model: val.trim() });
            }
          }}
        />
        <span className="jb-mono-chip">{props.botWorkspace}</span>
        <toolsPopover.ToolsCatalogPopover tools={props.tools} />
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
        <antd.Tag color={stateTagColor} style={{ marginInlineEnd: 0 }}>
          {stateTagText}
        </antd.Tag>
      </div>
    </header>
  );
}
