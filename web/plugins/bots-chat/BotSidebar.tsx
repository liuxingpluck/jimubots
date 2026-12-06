/**
 * 积木 AI 左侧机器人选择器组件：
 * 仅展示干净的机器人联系人列表（头像、名称、工作区、默认模型），点击切换并刷新连续对话流。
 * 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';

/** 机器人侧栏组件属性。 */
export interface BotSidebarProps {
  /** 选中机器人后可选回调（如移动端自动收起抽屉）。 */
  readonly onAfterSelect?: () => void;
}

/**
 * 渲染左侧机器人选择列表。
 * 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 * @param props 机器人侧栏组件属性。
 * @returns 机器人选择器 JSX 元素。
 */
export function BotSidebar(props: BotSidebarProps): react.JSX.Element {

  //==========================================================
  //  1. 订阅可用机器人列表、当前选中 ID 与刷新动作
  //==========================================================
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const selectedBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const loadingBots = botStoreMod.useBotStore((state) => state.loadingBots);
  const loadBots = botStoreMod.useBotStore((state) => state.loadBots);

  //==========================================================
  //  2. 渲染机器人清单头栏与可点选切换的联系人滚动列表
  //==========================================================
  return (
    <section className="jb-sidebar__bots" aria-label="机器人选择器">
      <div className="jb-section-head">
        <span className="jb-section-head__title">
          <antdIcons.RobotOutlined />
          <span>机器人 ({String(bots.length)})</span>
        </span>
        <span className="jb-section-head__actions">
          <antd.Tooltip title="刷新机器人列表">
            <antd.Button
              type="text"
              size="small"
              loading={loadingBots}
              icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新机器人列表"
              onClick={() => void loadBots()}
            />
          </antd.Tooltip>
        </span>
      </div>

      <div className="jb-scroll-list" role="listbox" aria-label="机器人列表">
        {bots.length === 0 && (
          <div className="jb-empty-hint">
            {loadingBots && '正在加载机器人配置…'}
            {!loadingBots && '暂无可用机器人，请检查 config.yaml'}
          </div>
        )}

        {bots.map((bot) => {
          const isActive = bot.id === selectedBotId;
          const initialChar = bot.name.trim().slice(0, 1);
          let avatarChar = '机';
          if (initialChar.length > 0) {
            avatarChar = initialChar;
          }

          return (
            <button
              key={bot.id}
              type="button"
              role="option"
              aria-selected={isActive}
              className="jb-bot-item"
              data-active={isActive}
              onClick={() => {
                chatStoreMod.switchActiveBot({ botId: bot.id });
                if (props.onAfterSelect !== undefined) {
                  props.onAfterSelect();
                }
              }}
            >
              <div className="jb-bot-item__top">
                <span className="jb-bot-item__name">
                  <span className="jb-bot-item__avatar" aria-hidden="true">
                    {avatarChar}
                  </span>
                  <span className="jb-bot-item__label" title={bot.name}>
                    {bot.name}
                  </span>
                </span>
                <span className="jb-bot-item__ws" title={`工作区：${bot.workspace}`}>
                  {bot.workspace}
                </span>
              </div>
              <span className="jb-bot-item__model" title={bot.model}>
                {bot.model}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
