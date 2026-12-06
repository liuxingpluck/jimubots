/**
 * 积木 AI 顶部栏已注册工具清单 Popover 组件：
 * 展示全部已注册工具的名称、中文归属插件标签与前台/后台可见范围，并在悬停时提示提供方插件。
 * 挂载方：web/plugins/bots-chat/ChatContextBar.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../types/Types.ts';

/** 工具归属插件 ID 到大白话中文名称的映射表。 */
const OWNER_CN_MAP: Readonly<Record<string, string>> = {
  'builtin-tools': '内置工具',
  bots: '机器人会话',
  workspaces: '工作区',
  checklist: '工作清单',
  scheduler: '定时任务',
  decision: '思考网与知识库',
  aobb: 'AOBB 浏览器',
};

/** 工具会话可见作用域到中文标签、颜色与悬停说明的映射表。 */
const SCOPE_CN_MAP: Readonly<
  Record<string, { readonly label: string; readonly tip: string; readonly color: string }>
> = {
  front: { label: '前台', tip: '前台对话中可直接调用', color: 'cyan' },
  work: { label: '后台', tip: '后台并发工作子会话中可调用', color: 'blue' },
};

/** 工具清单 Popover 组件属性。 */
export interface ToolsCatalogPopoverProps {
  /** 服务端返回的全部已注册工具列表。 */
  readonly tools: readonly types.ToolCatalogEntry[];
}

/**
 * 渲染已注册工具统计按钮与展开清单卡片。
 * 挂载方：web/plugins/bots-chat/ChatContextBar.tsx。
 * @param props 工具清单组件属性。
 * @returns 工具清单 Popover JSX 元素。
 */
export function ToolsCatalogPopover(props: ToolsCatalogPopoverProps): react.JSX.Element {

  //==========================================================
  //  1. 统计前台/后台会话可见工具路数并构建弹窗内容列表
  //==========================================================
  let frontCount = 0;
  let workCount = 0;
  for (const item of props.tools) {
    if (item.sessionKinds.includes('front')) {
      frontCount += 1;
    }
    if (item.sessionKinds.includes('work')) {
      workCount += 1;
    }
  }

  const content = (
    <div className="jb-tools-popover">
      <div className="jb-tools-popover__head">
        <span className="jb-tools-popover__title">已注册工具 ({String(props.tools.length)})</span>
        <span className="jb-tools-popover__stats">
          前台 {String(frontCount)} · 后台 {String(workCount)}
        </span>
      </div>
      {props.tools.length === 0 && (
        <div className="jb-empty-hint">暂无已注册工具或尚未加载完成。</div>
      )}
      {props.tools.length > 0 && (
        <div className="jb-tools-popover__list">
          {props.tools.map((tool) => {
            let ownerLabel = tool.owner;
            const mappedOwner = OWNER_CN_MAP[tool.owner];
            if (mappedOwner !== undefined) {
              ownerLabel = mappedOwner;
            }
            return (
              <div key={tool.name} className="jb-tools-popover__item">
                <div className="jb-tools-popover__item-top">
                  <span className="jb-tools-popover__name">{tool.name}</span>
                  <div className="jb-tools-popover__tags">
                    <antd.Tooltip title={`由「${ownerLabel} (${tool.owner})」插件提供`}>
                      <antd.Tag className="jb-tag-tight">{ownerLabel}</antd.Tag>
                    </antd.Tooltip>
                    {tool.sessionKinds.map((kind) => {
                      const mappedScope = SCOPE_CN_MAP[kind];
                      let scopeLabel = kind;
                      let scopeTip = `作用域：${kind}`;
                      let scopeColor = 'default';
                      if (mappedScope !== undefined) {
                        scopeLabel = mappedScope.label;
                        scopeTip = mappedScope.tip;
                        scopeColor = mappedScope.color;
                      }
                      return (
                        <antd.Tooltip key={kind} title={scopeTip}>
                          <antd.Tag color={scopeColor} className="jb-tag-tight">
                            {scopeLabel}
                          </antd.Tag>
                        </antd.Tooltip>
                      );
                    })}
                  </div>
                </div>
                <div className="jb-tools-popover__desc">{tool.description}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  //==========================================================
  //  2. 渲染带点击提示的顶部工具汇总触发按钮
  //==========================================================
  return (
    <antd.Popover trigger="click" placement="bottomLeft" content={content}>
      <antd.Tooltip title="查看当前已注册工具清单（归属插件与前台/后台可用范围）">
        <button type="button" className="jb-mono-chip jb-mono-chip--btn" aria-label="查看工具清单">
          <antdIcons.ToolOutlined />
          <span>工具 {String(props.tools.length)}</span>
        </button>
      </antd.Tooltip>
    </antd.Popover>
  );
}
