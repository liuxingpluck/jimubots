/**
 * 「待阅回复」收件箱抽屉与聊天消息气泡已读状态匹配辅助模块：
 * - 提供纯函数 `matchAssistantTurnsToReplyAcks`，将当前会话轨迹中的助手气泡与后端持久化 `messages` / `relay`
 *   记录按正文与时间戳稳健配对；
 * - 提供简洁、原生感的 `ReplyAckDrawer` 侧滑面板：聚合全部内部 Bot 与外部 Relay AI 的未确认回复，
 *   支持一键「跳转到该会话」、「✓ 确认已读」、「全部标为已读」与「刷新」。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as sharedUi from '@web/SharedUi';
import type * as types from './Types.ts';

/** 摘要文本最大显示字符数（提问与回复预览）。 */
const MAX_QUESTION_PREVIEW_CHARS = 90;
const MAX_REPLY_PREVIEW_CHARS = 180;

/** 兜底时间序配对最大允许时间差（120 秒，避免跨轮错绑已读芯片）。 */
const FALLBACK_PAIR_MAX_DELTA_MS = 120_000;

/** 「待阅回复」跳转目标定位参数（#783 单对象入参）。 */
export interface JumpToReplyTarget {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly messageId: string;    /** 目标 AI 回复消息 ID */
}

/** 「待阅回复」侧滑抽屉组件属性。 */
export interface ReplyAckDrawerProps {
  readonly open: boolean;                                                            /** 抽屉是否打开 */
  readonly drawerSize: number | string;                                              /** 抽屉宽度 */
  readonly items: readonly types.UnackedReplyItem[];                                 /** 未读 AI 回复问答列表 */
  readonly totalCount: number;                                                       /** 未读总条数 */
  readonly loading: boolean;                                                         /** 是否正在拉取列表 */
  readonly ackingMessageId: string | undefined;                                      /** 正在单条确认的消息 ID */
  readonly ackingAll: boolean;                                                       /** 是否正在执行全部标为已读 */
  readonly activeMessageId?: string;                                                 /** 当前在聊天区高亮定位的消息 ID */
  readonly errorText: string | undefined;                                            /** 可选拉取异常文案 */
  readonly onClose: () => void;                                                      /** 关闭抽屉回调 */
  readonly onRefresh: () => Promise<void>;                                           /** 刷新未读列表回调 */
  readonly onJumpToSession: (target: JumpToReplyTarget) => void;                     /** 跳转到指定会话并定位消息回调 */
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
  const compact = rawText.replace(/\s+/gu, ' ').trim();
  if (compact.length === 0) return '（无文本内容）';

  const chars = Array.from(compact);
  if (chars.length <= maxChars) return compact;

  return `${chars.slice(0, maxChars).join('')}…`;
}

/**
 * 将当前会话前端展示的助手回复气泡与服务端 `sessionReplies` 列表稳健配对（返回 `turnItem.id -> SessionReplyAckRef`）。
 * 优先按正文精确匹配（选时间戳最近者），余下项按顺序兜底配对，确保每条后端回复至多绑定一次。
 * @param turns 前端组织好的会话展示回合数组。
 * @param sessionReplies 服务端返回的当前会话回复已读引用列表（按时间升序）。
 * @returns 气泡节点 ID 到已读状态引用的映射表。
 */
export function matchAssistantTurnsToReplyAcks(
  turns: readonly types.ChatTurnDisplayItem[],
  sessionReplies: readonly types.SessionReplyAckRef[],
): ReadonlyMap<string, types.SessionReplyAckRef> {
  const result = new Map<string, types.SessionReplyAckRef>();
  if (turns.length === 0 || sessionReplies.length === 0) return result;

  const assistantTurns = turns.filter((entry) => entry.role === 'assistant' && entry.text.trim().length > 0);
  if (assistantTurns.length === 0) return result;

  const usedReplyIds = new Set<string>();
  const unmatchedTurns: types.ChatTurnDisplayItem[] = [];

  //M 第一轮：按正文精确匹配（存在重复回复文本时选择时间最接近的记录）。
  for (const turn of assistantTurns) {
    const cleanTurnText = turn.text.trim();
    let bestMatch: types.SessionReplyAckRef | undefined;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const ref of sessionReplies) {
      if (usedReplyIds.has(ref.messageId)) {
        continue;
      }
      if (ref.replyText.trim() !== cleanTurnText) {
        continue;
      }
      const delta = Math.abs(ref.createdAt - turn.timestamp);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestMatch = ref;
      }
    }
    if (bestMatch !== undefined) {
      usedReplyIds.add(bestMatch.messageId);
      result.set(turn.id, bestMatch);
      continue;
    }
    unmatchedTurns.push(turn);
  }

  //M 第二轮：对包含调试附录或格式微调的余下气泡，按剩余记录在 120 秒时间窗内择近配对，防止跨轮错绑。
  const remainingRefs = sessionReplies.filter((ref) => !usedReplyIds.has(ref.messageId));
  const usedFallbackIds = new Set<string>();
  for (const turn of unmatchedTurns) {
    let bestFallback: types.SessionReplyAckRef | undefined;
    let bestDelta = FALLBACK_PAIR_MAX_DELTA_MS + 1;
    for (const candidateRef of remainingRefs) {
      if (usedFallbackIds.has(candidateRef.messageId)) {
        continue;
      }
      const delta = Math.abs(candidateRef.createdAt - turn.timestamp);
      if (delta <= FALLBACK_PAIR_MAX_DELTA_MS && delta < bestDelta) {
        bestDelta = delta;
        bestFallback = candidateRef;
      }
    }
    if (bestFallback === undefined) {
      continue;
    }
    usedFallbackIds.add(bestFallback.messageId);
    result.set(turn.id, bestFallback);
  }

  return result;
}

/**
 * 「待阅回复」侧滑收件箱抽屉组件：
 * 集中展示全部未确认已读的内部 Bot 与外部 Relay AI 回复问答对，提供直达会话与单条/全部已读确认。
 * @param props 抽屉属性与交互回调。
 * @returns AntD Drawer 组件。
 */
export function ReplyAckDrawer(props: ReplyAckDrawerProps): react.JSX.Element {
  const hasItems = props.items.length > 0;
  let badgeClass = 'jb-reply-ack-drawer__count';
  if (props.totalCount > 0) {
    badgeClass = 'jb-reply-ack-drawer__count jb-reply-ack-drawer__count--active';
  }

  return (
    <antd.Drawer
      open={props.open}
      placement="right"
      size={props.drawerSize}
      onClose={props.onClose}
      title={
        <div className="jb-reply-ack-drawer__title">
          <antdIcons.InboxOutlined />
          <span>待阅回复</span>
          <span className={badgeClass}>{String(props.totalCount)}</span>
        </div>
      }
      extra={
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
            全部标为已读
          </antd.Button>
        </div>
      }
      styles={{ wrapper: { maxWidth: '100vw' }, body: { padding: '14px 16px' } }}
    >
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

              const handleAckAndJumpNext = async (): Promise<void> => {
                await props.onAckReply(item.messageId, true, item.sessionId);
                if (nextItem !== undefined && nextItem.sessionId.trim().length > 0) {
                  props.onJumpToSession({
                    sessionId: nextItem.sessionId,
                    messageId: nextItem.messageId,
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
                      {item.channel === 'feishu' && (
                        <span className="jb-reply-ack-channel">飞书</span>
                      )}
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
                          })
                        }
                      >
                        跳转到该会话
                      </antd.Button>
                    )}
                    {!canJump && (
                      <span className="jb-reply-ack-card__no-session">独立协同回信</span>
                    )}
                    <div className="jb-reply-ack-card__foot-actions">
                      {canAckAndNext && (
                        <antd.Button
                          size="small"
                          type="default"
                          loading={isBusy}
                          disabled={isBusy}
                          onClick={() => void handleAckAndJumpNext()}
                        >
                          ✓ 确认并下一条
                        </antd.Button>
                      )}
                      <antd.Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<antdIcons.CheckOutlined />}
                        loading={isBusy}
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
    </antd.Drawer>
  );
}
