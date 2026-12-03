/**
 * 积木 AI 顶部栏已注册工具清单 Popover 组件：
 * 展示全部已注册工具的名称、归属模块标签与 front/work 会话可见范围。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';

/** 工具清单 Popover 组件属性。 */
export interface ToolsCatalogPopoverProps {
  readonly tools: readonly types.ToolCatalogEntry[];    /** 服务端返回的全部已注册工具列表 */
}

/**
 * 渲染已注册工具统计按钮与展开清单卡片。
 * @param props 工具清单组件属性。
 * @returns 工具清单 Popover JSX 元素。
 */
export function ToolsCatalogPopover(props: ToolsCatalogPopoverProps): react.JSX.Element {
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
          front {String(frontCount)} · work {String(workCount)}
        </span>
      </div>
      {props.tools.length === 0 && (
        <div className="jb-empty-hint">暂无已注册工具或尚未加载完成。</div>
      )}
      {props.tools.length > 0 && (
        <div className="jb-tools-popover__list">
          {props.tools.map((tool) => (
            <div key={tool.name} className="jb-tools-popover__item">
              <div className="jb-tools-popover__item-top">
                <span className="jb-tools-popover__name">{tool.name}</span>
                <div className="jb-tools-popover__tags">
                  <antd.Tag style={{ marginInlineEnd: 0 }}>{tool.owner}</antd.Tag>
                  {tool.sessionKinds.map((kind) => {
                    let kindColor = 'purple';
                    if (kind === 'front') {
                      kindColor = 'cyan';
                    }
                    return (
                      <antd.Tag key={kind} color={kindColor} style={{ marginInlineEnd: 0 }}>
                        {kind}
                      </antd.Tag>
                    );
                  })}
                </div>
              </div>
              <div className="jb-tools-popover__desc">{tool.description}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <antd.Popover trigger="click" placement="bottomLeft" content={content}>
      <antd.Tooltip title="查看当前已注册工具清单（归属模块与 front/work 可见性）">
        <button type="button" className="jb-mono-chip jb-mono-chip--btn" aria-label="查看工具清单">
          <antdIcons.ToolOutlined />
          <span>工具 {String(props.tools.length)}</span>
        </button>
      </antd.Tooltip>
    </antd.Popover>
  );
}
