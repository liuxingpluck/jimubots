/**
 * JimuBots Bots 模式纯净左栏机器人列表组件（Boss #170 重构）：
 * 1. 左栏仅聚焦展示动态机器人列表，给予充裕留白，不再混排跨 Bot 的全局「最近会话」；
 * 2. 区块头与空态提供显式「导入」Spoke 外部渠道 Bot 入口，1 步直达快速导入弹窗；
 * 3. 每行右侧按优先级展示至多一个紧凑活动信号（未读待阅数 > 本地运行脉冲点 > 外部 AI 待回执青点）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as api from './Api.ts';
import type * as sessionModel from './SessionModel.ts';
import type * as types from './Types.ts';

/** Bot 侧栏组件属性。 */
export interface BotsSidebarProps {
  readonly botList: readonly types.BotProfile[];                                     /** 动态机器人列表 */
  readonly botAvatarMap: Readonly<Record<string, string>>;                           /** 机器人自定义图标映射 */
  readonly loadingBots: boolean;                                                     /** 是否正在拉取机器人列表 */
  readonly selectedBotId: string;                                                    /** 当前选中的机器人 ID */
  readonly activityByBot: ReadonlyMap<string, sessionModel.BotActivitySummary>;      /** 各机器人活动摘要表 */
  readonly canImportSpoke: boolean;                                                  /** 是否显示「导入」外部渠道入口 */
  readonly onSelectBot: (botProfile: types.BotProfile) => void;                      /** 切换对话机器人回调 */
  readonly onChangeBotAvatar: (botId: string, emoji: string) => void;                /** 更改机器人自定义图标回调 */
  readonly onRefreshBots: () => Promise<void>;                                       /** 刷新机器人清单回调 */
  readonly onOpenSpokeImport: () => void;                                            /** 打开 Spoke 快速导入弹窗回调 */
}

/**
 * 渲染单行机器人右侧紧凑活动信号（未读数字 > 本地运行脉冲 > 外部 AI 静态青点，至多显示一个）。
 * @param summary 单个机器人的活动聚合摘要。
 * @returns 活动徽标元素或 null。
 */
function renderBotActivityBadge(
  summary: sessionModel.BotActivitySummary | undefined,
): react.JSX.Element | null {
  if (summary === undefined) return null;

  if (summary.unackedCount > 0) {
    let badgeText = String(summary.unackedCount);
    if (summary.unackedCount > 99) {
      badgeText = '99+';
    }
    return (
      <span
        className="jb-bot-item__activity jb-bot-item__activity--unacked"
        title={`有 ${String(summary.unackedCount)} 条待阅回复`}
        aria-label={`有 ${String(summary.unackedCount)} 条待阅回复`}
      >
        {badgeText}
      </span>
    );
  }

  if (summary.runningCount > 0) {
    return (
      <span
        className="jb-bot-item__activity jb-bot-item__activity--running"
        title={`${String(summary.runningCount)} 个会话正在本地运行`}
        aria-label={`${String(summary.runningCount)} 个会话正在本地运行`}
      />
    );
  }

  if (summary.relayPendingCount > 0) {
    return (
      <span
        className="jb-bot-item__activity jb-bot-item__activity--relay"
        title={`${String(summary.relayPendingCount)} 个会话正在等待外部 AI 回执`}
        aria-label={`${String(summary.relayPendingCount)} 个会话正在等待外部 AI 回执`}
      />
    );
  }

  return null;
}

/**
 * Bots 模式纯净左栏：仅展示机器人列表、自定义图标切换与显式「导入」入口。
 * @param props 侧栏属性。
 * @returns 侧栏面板元素。
 */
export function BotsSidebar(props: BotsSidebarProps): react.JSX.Element {
  const [avatarEditorBotId, setAvatarEditorBotId] = react.useState<string | undefined>(undefined);

  return (
    <div className="jb-sidebar-panel">
      <section className="jb-sidebar-section jb-sidebar-section--bots" aria-label="机器人选择器">
        <div className="jb-section-head">
          <span className="jb-section-head__title">
            <antdIcons.RobotOutlined /> 机器人 ({String(props.botList.length)})
          </span>
          <span className="jb-section-head__actions">
            {props.canImportSpoke && (
              <antd.Tooltip title="粘贴好友发来的限时邀请链接，直接接入外部渠道 Bot">
                <antd.Button
                  type="text"
                  size="small"
                  icon={<antdIcons.UserAddOutlined />}
                  aria-label="导入外部渠道 Bot"
                  onClick={props.onOpenSpokeImport}
                >
                  <span className="jb-btn-label">导入</span>
                </antd.Button>
              </antd.Tooltip>
            )}
            <antd.Tooltip title="刷新机器人列表">
              <antd.Button
                type="text"
                size="small"
                loading={props.loadingBots}
                icon={<antdIcons.ReloadOutlined />}
                aria-label="刷新机器人列表"
                onClick={() => void props.onRefreshBots()}
              />
            </antd.Tooltip>
          </span>
        </div>

        <div className="jb-scroll-list">
          {props.botList.length === 0 && (
            <div className="jb-bot-empty-box">
              <div className="jb-bot-empty-box__text">
                {props.loadingBots && '正在加载机器人名单…'}
                {!props.loadingBots && '暂无可用机器人，请检查配置或直接导入外部渠道邀请链接'}
              </div>
              {!props.loadingBots && props.canImportSpoke && (
                <antd.Button
                  type="primary"
                  size="small"
                  icon={<antdIcons.UserAddOutlined />}
                  onClick={props.onOpenSpokeImport}
                >
                  粘贴邀请链接导入
                </antd.Button>
              )}
            </div>
          )}

          {props.botList.map((botProfile) => {
            const isActiveBot = botProfile.id === props.selectedBotId;
            const botAvatar = api.resolveBotAvatarEmoji({
              botId: botProfile.id,
              botName: botProfile.name,
              customMap: props.botAvatarMap,
            });
            const pickerOpen = avatarEditorBotId === botProfile.id;
            const activityBadge = renderBotActivityBadge(props.activityByBot.get(botProfile.id));

            const avatarPickerContent = (
              <div className="jb-bot-avatar-popover" onClick={(ev) => ev.stopPropagation()}>
                <div className="jb-bot-avatar-popover__title">选择机器人图标</div>
                <div className="jb-ctx-avatar-grid">
                  {api.BOT_AVATAR_PRESETS.map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      className="jb-ctx-avatar-btn"
                      data-active={preset.emoji === botAvatar}
                      title={preset.label}
                      aria-label={`设为 ${preset.label}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        props.onChangeBotAvatar(botProfile.id, preset.emoji);
                        setAvatarEditorBotId(undefined);
                      }}
                    >
                      {preset.emoji}
                    </button>
                  ))}
                </div>
              </div>
            );

            const isRemotePeer = botProfile.isRemotePeer === true;
            const remoteOnline =
              botProfile.remoteStatus?.connected === true && botProfile.remoteStatus.authenticated === true;
            let remoteDotClass = 'jb-bot-item__remote-dot jb-bot-item__remote-dot--reconnecting';
            let remoteStatusLabel = '远程主机 · 重连中…';
            if (remoteOnline) {
              remoteDotClass = 'jb-bot-item__remote-dot jb-bot-item__remote-dot--online';
              remoteStatusLabel = '远程主机 · 已连接';
            }
            if (botProfile.remoteStatus?.nodeId !== undefined && botProfile.remoteStatus.nodeId.length > 0) {
              remoteStatusLabel = `${remoteStatusLabel} (${botProfile.remoteStatus.nodeId})`;
            }
            let botItemClass = 'jb-bot-item';
            if (isRemotePeer) {
              botItemClass = 'jb-bot-item jb-bot-item--remote';
            }

            return (
              <div
                key={botProfile.id}
                role="button"
                tabIndex={0}
                className={botItemClass}
                data-active={isActiveBot}
                onClick={() => props.onSelectBot(botProfile)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    props.onSelectBot(botProfile);
                  }
                }}
              >
                <span className="jb-bot-item__top">
                  <span className="jb-bot-item__name">
                    {isRemotePeer && (
                      <span
                        className="jb-bot-avatar jb-bot-avatar--remote"
                        title={remoteStatusLabel}
                        aria-hidden="true"
                      >
                        <antdIcons.GlobalOutlined />
                      </span>
                    )}
                    {!isRemotePeer && (
                      <antd.Popover
                        open={pickerOpen}
                        trigger="click"
                        placement="rightTop"
                        arrow={false}
                        styles={{ container: { padding: 8 } }}
                        onOpenChange={(nextOpen) => {
                          if (nextOpen) {
                            setAvatarEditorBotId(botProfile.id);
                            return;
                          }
                          setAvatarEditorBotId(undefined);
                        }}
                        content={avatarPickerContent}
                      >
                        <button
                          type="button"
                          className="jb-bot-avatar"
                          title="点击自定义机器人图标"
                          aria-label={`自定义 ${botProfile.name} 图标`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                          }}
                        >
                          {botAvatar}
                        </button>
                      </antd.Popover>
                    )}
                    <span className="jb-bot-item__label">{botProfile.name}</span>
                  </span>
                  <span className="jb-bot-item__right-meta">
                    {activityBadge}
                    {isRemotePeer && (
                      <span
                        className="jb-bot-item__remote-badge"
                        title={remoteStatusLabel}
                        aria-label={remoteStatusLabel}
                      >
                        <span className={remoteDotClass} aria-hidden="true" />
                        <span>远程</span>
                      </span>
                    )}
                    {!isRemotePeer && <span className="jb-bot-item__ws">{botProfile.workspace}</span>}
                  </span>
                </span>

                {isRemotePeer && (
                  <span className="jb-bot-item__model" title={botProfile.remoteStatus?.hubUrl ?? remoteStatusLabel}>
                    {remoteStatusLabel}
                  </span>
                )}
                {!isRemotePeer && botProfile.exclusiveHelper !== undefined && (
                  <span
                    className="jb-bot-item__takeover"
                    title={
                      `由外部 AI「${botProfile.exclusiveHelper.displayName}」`
                      + `（${botProfile.exclusiveHelper.workerId}）独占接管直通`
                    }
                  >
                    <span className="jb-bot-item__takeover-dot" aria-hidden="true" />
                    <span>被 {botProfile.exclusiveHelper.displayName} 接管</span>
                  </span>
                )}
                {!isRemotePeer && botProfile.exclusiveHelper === undefined && (
                  <span className="jb-bot-item__model" title={botProfile.model}>
                    {botProfile.model}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
