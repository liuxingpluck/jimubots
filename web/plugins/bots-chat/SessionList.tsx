/**
 * 积木 AI 左侧历史会话列表组件：
 * 按当前选中机器人展示 20 位时间有序会话列表，支持新建会话、关键词过滤与点击回溯。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';

/** 会话列表组件属性。 */
export interface SessionListProps {
  readonly onAfterSelect?: () => void;    /** 选中会话或新建会话后的可选回调 */
}

/** 会话状态对应圆点样式与中文标签查表。 */
const SESSION_STATUS_STYLE: Readonly<
  Record<types.SessionState, { readonly dotClass: string; readonly label: string }>
> = {
  idle: { dotClass: 'jb-status-dot--muted', label: '空闲' },
  running: { dotClass: 'jb-status-dot--running', label: '运行中' },
  done: { dotClass: 'jb-status-dot--ok', label: '已完成' },
  stopped: { dotClass: 'jb-status-dot--warn', label: '已停止' },
  failed: { dotClass: 'jb-status-dot--err', label: '失败' },
};

/**
 * 格式化时间戳为紧凑可读时间文本（今日显示 HH:mm，跨日显示 MM-DD HH:mm）。
 * @param input 毫秒时间戳包装对象。
 * @returns 紧凑时间标签。
 */
function formatCompactClock(input: { readonly timestampMs: number }): string {
  const now = new Date();
  const target = new Date(input.timestampMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  const sameDay =
    now.getFullYear() === target.getFullYear()
    && now.getMonth() === target.getMonth()
    && now.getDate() === target.getDate();
  if (sameDay) return `${hh}:${mm}`;

  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${month}-${day} ${hh}:${mm}`;
}

/**
 * 渲染当前机器人的历史会话与新建会话面板。
 * @param props 会话列表组件属性。
 * @returns 会话列表 JSX 元素。
 */
export function SessionList(props: SessionListProps): react.JSX.Element {
  const [keyword, setKeyword] = react.useState<string>('');
  const selectedBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const sessions = chatStoreMod.useChatStore((state) => state.sessions);
  const activeSessionId = chatStoreMod.useChatStore((state) => state.activeSessionId);
  const loadingSessions = chatStoreMod.useChatStore((state) => state.loadingSessions);
  const loadSessions = chatStoreMod.useChatStore((state) => state.loadSessions);
  const selectSession = chatStoreMod.useChatStore((state) => state.selectSession);
  const startNewSession = chatStoreMod.useChatStore((state) => state.startNewSession);

  const cleanKeyword = keyword.trim().toLowerCase();
  const visibleSessions = react.useMemo(() => {
    if (cleanKeyword.length === 0) return sessions;

    return sessions.filter((item) => {
      return (
        item.id.toLowerCase().includes(cleanKeyword)
        || item.reply.toLowerCase().includes(cleanKeyword)
      );
    });
  }, [sessions, cleanKeyword]);

  return (
    <section className="jb-sidebar__sessions" aria-label="会话列表">
      <div className="jb-section-head">
        <span className="jb-section-head__title">
          <antdIcons.MessageOutlined />
          <span>会话 ({String(sessions.length)})</span>
        </span>
        <span className="jb-section-head__actions">
          <antd.Tooltip title="刷新会话列表">
            <antd.Button
              type="text"
              size="small"
              loading={loadingSessions}
              icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新会话列表"
              onClick={() => {
                if (selectedBotId.length > 0) {
                  void loadSessions({ botId: selectedBotId });
                }
              }}
            />
          </antd.Tooltip>
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.PlusOutlined />}
            onClick={() => {
              startNewSession();
              if (props.onAfterSelect !== undefined) {
                props.onAfterSelect();
              }
            }}
          >
            新会话
          </antd.Button>
        </span>
      </div>

      <div className="jb-session-filter">
        <antd.Input
          size="small"
          allowClear
          prefix={<antdIcons.SearchOutlined />}
          placeholder="筛选 20 位 ID 或回复摘要…"
          aria-label="筛选历史会话"
          value={keyword}
          onChange={(ev) => setKeyword(ev.target.value)}
        />
      </div>

      <div className="jb-scroll-list" role="listbox" aria-label="历史会话列表">
        {visibleSessions.length === 0 && (
          <div className="jb-empty-hint">
            {loadingSessions && '正在同步历史会话…'}
            {!loadingSessions && '暂无历史会话，直接发送首句即可创建'}
          </div>
        )}

        {visibleSessions.map((item) => {
          const isActive = item.id === activeSessionId;
          const statusLookup: Readonly<Record<string, { readonly dotClass: string; readonly label: string }>> =
            SESSION_STATUS_STYLE;
          let statusMeta = SESSION_STATUS_STYLE.idle;
          const matchedStatus = statusLookup[item.state];
          if (matchedStatus !== undefined) {
            statusMeta = matchedStatus;
          }
          let previewText = '空白会话（等待首句输入）';
          if (item.reply.trim().length > 0) {
            previewText = item.reply.trim();
          }

          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={isActive}
              className="jb-session-item"
              data-active={isActive}
              onClick={() => {
                void selectSession({ sessionId: item.id });
                if (props.onAfterSelect !== undefined) {
                  props.onAfterSelect();
                }
              }}
            >
              <div className="jb-session-item__top">
                <span className="jb-session-item__id" title={item.id}>
                  {item.id}
                </span>
                <span className={`jb-status-dot ${statusMeta.dotClass}`} title={statusMeta.label} />
              </div>
              <span className="jb-session-item__preview" title={previewText}>
                {previewText}
              </span>
              <div className="jb-session-item__meta">
                <span>{statusMeta.label}</span>
                <span>·</span>
                <span>{String(item.steps)} 步</span>
                <span>·</span>
                <span>{formatCompactClock({ timestampMs: item.updatedAt })}</span>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
