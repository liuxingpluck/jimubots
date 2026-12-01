/**
 * 「待阅回复」收件箱组件（桌面 `>= 1080px` 无遮挡右侧停靠面板 + 窄屏抽屉）：
 * 纯函数匹配/定位/乐观更新逻辑统一收敛于 `SessionModel.ts` 并在此透传导出，便于 `bun test` 零 React 依赖直测。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as sharedUi from '@web/SharedUi';
import * as sessionModel from './SessionModel.ts';
import type * as types from './Types.ts';

export type {
  ApplyOptimisticReplyAckInput,
  ApplyOptimisticReplyAckResult,
  FindReplyAckStreamMatchInput,
  JumpToReplyTarget,
  ReplyAckStreamMatchResult,
  ReplyAckStreamTurnEntry,
  RollbackOptimisticReplyAckInput,
  RollbackOptimisticReplyAckResult,
  ShouldDockReplyAckInput,
} from './SessionModel.ts';

export const REPLY_ACK_DOCK_MIN_WIDTH_PX = sessionModel.REPLY_ACK_DOCK_MIN_WIDTH_PX;
export const shouldDockReplyAckPanel = sessionModel.shouldDockReplyAckPanel;
export const normalizeReplyMatchText = sessionModel.normalizeReplyMatchText;
export const matchAssistantTurnsToReplyAcks = sessionModel.matchAssistantTurnsToReplyAcks;
export const findReplyAckStreamMatch = sessionModel.findReplyAckStreamMatch;
export const applyOptimisticReplyAck = sessionModel.applyOptimisticReplyAck;
export const rollbackOptimisticReplyAck = sessionModel.rollbackOptimisticReplyAck;

/** 摘要文本最大显示字符数（提问与回复预览）。 */
const MAX_QUESTION_PREVIEW_CHARS = 90;
const MAX_REPLY_PREVIEW_CHARS = 180;

/** 「待阅回复」组件属性（支持桌面无遮挡停靠 `docked` 与窄屏浮层 `drawer` 两种形态）。 */
export interface ReplyAckDrawerProps {
  readonly open: boolean;                                                            /** 面板是否打开 */
  readonly variant?: 'drawer' | 'docked';                                            /** 展示形态（默认 drawer） */
  readonly drawerSize: number | string;                                              /** 窄屏抽屉宽度 */
  readonly items: readonly types.UnackedReplyItem[];                                 /** 未读 AI 回复问答列表 */
  readonly totalCount: number;                                                       /** 未读总条数 */
  readonly loading: boolean;                                                         /** 是否正在拉取列表 */
  readonly ackingMessageId: string | undefined;                                      /** 正在单条确认的消息 ID */
  readonly ackingAll: boolean;                                                       /** 是否正在执行全部标为已读 */
  readonly activeMessageId?: string;                                                 /** 当前在聊天区高亮定位的消息 ID */
  readonly errorText: string | undefined;                                            /** 可选拉取异常文案 */
  readonly onClose: () => void;                                                      /** 关闭面板回调 */
  readonly onRefresh: () => Promise<void>;                                           /** 刷新未读列表回调 */
  readonly onJumpToSession: (target: sessionModel.JumpToReplyTarget) => void;        /** 跳转到指定会话并定位消息回调 */
  readonly onAckReply: (messageId: string, acked: boolean, sessionId?: string) => Promise<void>; /** 确认单条已读回调 */
  readonly onAckAll: () => Promise<void>;                                            /** 全部标为已读回调 */
}

/**
 * 裁剪单段预览文本（折叠多余换行并按 Unicode 码点安全截断）。
 * @param rawText 原始文本。
 * @param maxChars 最大字符数上限。
 * @returns 适合卡片预览的紧凑文本。
 */
function buildPreviewSnippet(rawText: string, maxChars: number): string {
  const compact = sessionModel.normalizeReplyMatchText(rawText);
  if (compact.length === 0) return '（无文本内容）';

  const chars = Array.from(compact);
  if (chars.length <= maxChars) return compact;

  return `${chars.slice(0, maxChars).join('')}…`;
}

/**
 * 「待阅回复」收件箱组件：
 * - `variant === 'docked'`（桌面 `>= 1080px`）：渲染为无遮挡右侧内联停靠面板，聊天流与滚动条零覆盖；
 * - `variant === 'drawer'`（窄屏 `< 1080px` / 移动端）：渲染为 AntD 侧滑 Drawer。
 * @param props 面板属性与交互回调。
 * @returns Docked 停靠面板、AntD Drawer 或 null。
 */
export function ReplyAckDrawer(props: ReplyAckDrawerProps): react.JSX.Element | null {
  const isDocked = props.variant === 'docked';
  if (isDocked && !props.open) return null;

  const hasItems = props.items.length > 0;
  let badgeClass = 'jb-reply-ack-drawer__count';
  if (props.totalCount > 0) {
    badgeClass = 'jb-reply-ack-drawer__count jb-reply-ack-drawer__count--active';
  }

  const titleNode = (
    <div className="jb-reply-ack-drawer__title">
      <antdIcons.InboxOutlined />
      <span>待阅回复</span>
      <span className={badgeClass}>{String(props.totalCount)}</span>
    </div>
  );

  const headActionsNode = (
    <div className="jb-reply-ack-drawer__head-actions">
      <antd.Button
        size="small"
        icon={<antdIcons.ReloadOutlined spin={props.loading} />}
        disabled={props.loading}
        onClick={() => void props.onRefresh()}
      >
        刷新
      </antd.Button>
      <antd.Button
        size="small"
        type="primary"
        icon={<antdIcons.CheckOutlined />}
        disabled={!hasItems || props.ackingAll}
        loading={props.ackingAll}
        onClick={() => void props.onAckAll()}
      >
        全部已读
      </antd.Button>
      {isDocked && (
        <antd.Tooltip title="收起待阅面板">
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.CloseOutlined />}
            aria-label="收起待阅回复面板"
            onClick={props.onClose}
          />
        </antd.Tooltip>
      )}
    </div>
  );

  const bodyNode = (
    <div className="jb-reply-ack-drawer__body">
      {props.errorText !== undefined && (
        <antd.Alert type="error" showIcon message={props.errorText} style={{ marginBottom: 12 }} />
      )}

      {props.loading && !hasItems && (
        <div className="jb-reply-ack-drawer__empty">
          <antd.Spin />
          <span>正在加载待阅 AI 回复…</span>
        </div>
      )}

      {!props.loading && !hasItems && props.errorText === undefined && (
        <div className="jb-reply-ack-drawer__empty">
          <span className="jb-reply-ack-drawer__empty-icon" aria-hidden="true">
            <antdIcons.CheckCircleOutlined />
          </span>
          <strong>全部 AI 回复均已确认已读</strong>
          <span>后续内部 Bot 或外部 AI 发出新回复时，会自动汇聚到这里提醒审阅。</span>
        </div>
      )}

      {hasItems && (
        <div className="jb-reply-ack-list" role="list" aria-label="未读 AI 回复列表">
          {props.items.map((item, itemIdx) => {
            const isBusy = props.ackingMessageId === item.messageId || props.ackingAll;
            const canJump = item.sessionId.trim().length > 0;
            const isCurrent = props.activeMessageId === item.messageId;
            const nextItem = props.items[itemIdx + 1] ?? props.items[itemIdx - 1];
            const canAckAndNext = nextItem !== undefined && nextItem.sessionId.trim().length > 0;
            let cardClass = 'jb-reply-ack-card';
            let ariaCurrentAttr: 'true' | undefined;
            if (isCurrent) {
              cardClass = 'jb-reply-ack-card jb-reply-ack-card--current';
              ariaCurrentAttr = 'true';
            }
            let sourceChipClass = 'jb-reply-ack-source jb-reply-ack-source--bot';
            if (item.isExternalRelay) {
              sourceChipClass = 'jb-reply-ack-source jb-reply-ack-source--relay';
            }

            /** 瞬时乐观已读并立即跳转下一条（绝不阻塞等待网络回包）。 */
            const handleAckAndJumpNext = (): void => {
              void props.onAckReply(item.messageId, true, item.sessionId);
              if (nextItem !== undefined && nextItem.sessionId.trim().length > 0) {
                props.onJumpToSession({
                  sessionId: nextItem.sessionId,
                  messageId: nextItem.messageId,
                  replyText: nextItem.replyText,
                  createdAt: nextItem.createdAt,
                });
              }
            };

            return (
              <article
                key={item.messageId}
                className={cardClass}
                role="listitem"
                aria-current={ariaCurrentAttr}
              >
                <div className="jb-reply-ack-card__top">
                  <div className="jb-reply-ack-card__tags">
                    <span className={sourceChipClass} title={item.sourceLabel}>
                      {item.isExternalRelay && <antdIcons.ApiOutlined />}
                      {!item.isExternalRelay && <antdIcons.RobotOutlined />}
                      <span>{item.sourceLabel}</span>
                    </span>
                    {item.channel === 'feishu' && <span className="jb-reply-ack-channel">飞书</span>}
                  </div>
                  <span
                    className="jb-reply-ack-card__time"
                    title={sharedUi.formatFullDateTime(item.createdAt)}
                  >
                    {sharedUi.formatCompactTime(item.createdAt)}
                  </span>
                </div>

                <div className="jb-reply-ack-card__qa">
                  <div className="jb-reply-ack-card__q" title={item.questionText}>
                    <span className="jb-reply-ack-qa-tag jb-reply-ack-qa-tag--q">问</span>
                    <span className="jb-reply-ack-card__q-text">
                      {buildPreviewSnippet(item.questionText, MAX_QUESTION_PREVIEW_CHARS)}
                    </span>
                  </div>
                  <div className="jb-reply-ack-card__a" title={item.replyText}>
                    <span className="jb-reply-ack-qa-tag jb-reply-ack-qa-tag--a">答</span>
                    <span className="jb-reply-ack-card__a-text">
                      {buildPreviewSnippet(item.replyText, MAX_REPLY_PREVIEW_CHARS)}
                    </span>
                  </div>
                </div>

                <div className="jb-reply-ack-card__foot">
                  {canJump && (
                    <antd.Button
                      size="small"
                      type="text"
                      icon={<antdIcons.EnterOutlined />}
                      onClick={() =>
                        props.onJumpToSession({
                          sessionId: item.sessionId,
                          messageId: item.messageId,
                          replyText: item.replyText,
                          createdAt: item.createdAt,
                        })
                      }
                    >
                      定位到消息
                    </antd.Button>
                  )}
                  {!canJump && <span className="jb-reply-ack-card__no-session">独立协同回信</span>}
                  <div className="jb-reply-ack-card__foot-actions">
                    {canAckAndNext && (
                      <antd.Button
                        size="small"
                        type="default"
                        disabled={isBusy}
                        onClick={handleAckAndJumpNext}
                      >
                        ✓ 确认并下一条
                      </antd.Button>
                    )}
                    <antd.Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<antdIcons.CheckOutlined />}
                      disabled={isBusy}
                      onClick={() => void props.onAckReply(item.messageId, true, item.sessionId)}
                    >
                      ✓ 确认已读
                    </antd.Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );

  if (isDocked) {
    return (
      <aside className="jb-reply-ack-dock" aria-label="待阅回复右侧停靠面板">
        <header className="jb-reply-ack-dock__head">
          {titleNode}
          {headActionsNode}
        </header>
        <div className="jb-reply-ack-dock__body">{bodyNode}</div>
      </aside>
    );
  }

  return (
    <antd.Drawer
      open={props.open}
      placement="right"
      size={props.drawerSize}
      onClose={props.onClose}
      title={titleNode}
      extra={headActionsNode}
      styles={{ wrapper: { maxWidth: '100vw' }, body: { padding: '14px 16px' } }}
    >
      {bodyNode}
    </antd.Drawer>
  );
}
