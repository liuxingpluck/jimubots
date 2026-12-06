/**
 * 积木 AI 对话执行模式切换按钮与 CLI/Bash 命令审核卡片组件（ToolApprovalCards）：
 * 1. ExecutionModeToggle：嵌在对话输入框底栏，一键切换「审核确认模式（默认）」与「自动执行模式」；
 * 2. PendingApprovalCardsBar：在输入框上方展示等待用户允许的 CLI 命令审核卡片，
 *    新卡片出现时自动触发桌面任务栏与标题闪烁，支持「允许执行」「本会话自动放行」「拒绝」。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as approvalApi from '../../core/ApprovalApi.ts';
import * as attentionFlashUtils from '../../utils/AttentionFlashUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';

/** 有运行中会话时高频检查待审核卡片的周期（2 秒）。 */
const ACTIVE_APPROVAL_POLL_MS = 2_000;

/** 无运行中会话时的低频兜底检查周期（12 秒，避免空转）。 */
const IDLE_APPROVAL_POLL_MS = 12_000;

/** 执行模式切换按钮属性契约。 */
export interface ExecutionModeToggleProps {
  readonly mode: approvalApi.ExecutionMode;                                         /** 当前执行模式 */
  readonly disabled?: boolean;                                                      /** 是否禁用切换 */
  readonly onChange: (input: { readonly mode: approvalApi.ExecutionMode }) => void; /** 模式变更回调 */
}

/**
 * 渲染输入框底栏的「审核确认 / 自动模式」模式切换胶囊按钮。
 * @param props 当前模式与切换回调。
 * @returns 模式切换按钮 JSX 元素。
 */
export function ExecutionModeToggle(props: ExecutionModeToggleProps): react.JSX.Element {
  const isAuto = props.mode === 'auto';
  let label = '审核确认';
  let tooltip = '当前为审核确认模式：AI 运行 CLI/Bash 命令前会弹审核卡片并闪烁任务栏请求允许（点击切换为自动模式）';
  if (isAuto) {
    label = '自动模式';
    tooltip = '当前为自动模式：AI 可直接运行工作区常规 CLI 命令（毁灭性高危系统命令仍强制拦截；点击切回审核确认）';
  }

  return (
    <antd.Tooltip title={tooltip} placement="top">
      <button
        type="button"
        className="jb-exec-mode-btn"
        data-mode={props.mode}
        disabled={props.disabled === true}
        aria-label={`工具执行模式：${label}`}
        onClick={() => {
          let nextMode: approvalApi.ExecutionMode = 'auto';
          if (isAuto) {
            nextMode = 'approve';
          }
          props.onChange({ mode: nextMode });
        }}
      >
        {!isAuto && <antdIcons.SafetyCertificateOutlined />}
        {isAuto && <antdIcons.ThunderboltOutlined />}
        <span>{label}</span>
      </button>
    </antd.Tooltip>
  );
}

/** 待审核命令卡片栏组件属性契约。 */
export interface PendingApprovalCardsBarProps {
  readonly botId: string;                                                       /** 当前聊天机器人 ID */
  readonly runningCount: number;                                                /** 当前运行中并发回合数 */
  readonly onSwitchedToAuto?: () => void;                                       /** 用户点击自动放行后的可选回调 */
}

/**
 * 渲染等待用户允许的 CLI/Bash 命令审核卡片停靠条（支持允许、本会话自动放行与拒绝）。
 * @param props 当前机器人 ID 与运行回合数。
 * @returns 有待审核项时返回卡片停靠栏，否则返回 null。
 */
export function PendingApprovalCardsBar(props: PendingApprovalCardsBarProps): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();
  const [items, setItems] = react.useState<readonly approvalApi.ToolApprovalItem[]>([]);
  const [busyId, setBusyId] = react.useState<string>('');
  const seenIdsRef = react.useRef<Set<string>>(new Set());

  const loadApprovals = react.useCallback(async (): Promise<void> => {
    if (props.botId.trim().length === 0) {
      setItems([]);
      return;
    }
    try {
      const list = await approvalApi.fetchPendingApprovals({ botId: props.botId, silent: true });
      setItems(list);
      let hasNewCard = false;
      for (const card of list) {
        if (!seenIdsRef.current.has(card.id)) {
          seenIdsRef.current.add(card.id);
          hasNewCard = true;
        }
      }
      if (hasNewCard) {
        attentionFlashUtils.triggerNewMessageAttention({
          label: '⚡ 待审核命令',
          forceFlash: true,
        });
      }
    } catch {
      return;
    }
  }, [props.botId]);

  react.useEffect(() => {
    void loadApprovals();
    let intervalMs = IDLE_APPROVAL_POLL_MS;
    if (props.runningCount > 0 || items.length > 0) {
      intervalMs = ACTIVE_APPROVAL_POLL_MS;
    }
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden && props.runningCount === 0) return;

      void loadApprovals();
    }, intervalMs);
    return () => window.clearInterval(timerId);
  }, [loadApprovals, props.runningCount, items.length]);

  const handleDecide = async (input: {
    readonly id: string;
    readonly decision: approvalApi.ToolApprovalDecision;
  }): Promise<void> => {
    if (busyId.length > 0) return;

    setBusyId(input.id);
    try {
      await approvalApi.decideToolApproval({ id: input.id, decision: input.decision });
      setItems((prev) => prev.filter((item) => item.id !== input.id));
      if (input.decision === 'approve') {
        void antdMsg.success('已允许执行该命令');
      }
      if (input.decision === 'approve_all') {
        void antdMsg.success('已允许执行，本会话后续命令自动放行');
        if (props.onSwitchedToAuto !== undefined) {
          props.onSwitchedToAuto();
        }
      }
      if (input.decision === 'deny') {
        void antdMsg.info('已拒绝执行该命令');
      }
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '提交审核裁决失败' }));
    } finally {
      setBusyId('');
    }
  };

  if (items.length === 0) return null;

  return (
    <section className="jb-approval-dock" aria-label="待审核 CLI 命令卡片">
      {items.map((card) => {
        const isBusy = busyId === card.id;
        return (
          <article key={card.id} className="jb-approval-card">
            <header className="jb-approval-card__head">
              <span className="jb-approval-card__badge">
                <antdIcons.CodeOutlined />
                <span>命令执行审核</span>
              </span>
              <span className="jb-approval-card__cwd" title={`工作区目录：${card.cwd}`}>
                目录：{card.cwd}
              </span>
            </header>

            {card.reason.length > 0 && <div className="jb-approval-card__reason">{card.reason}</div>}
            <pre className="jb-approval-card__cmd"><code>{card.command}</code></pre>

            <footer className="jb-approval-card__actions">
              <antd.Button
                type="primary"
                size="small"
                icon={<antdIcons.CheckOutlined />}
                loading={isBusy}
                onClick={() => void handleDecide({ id: card.id, decision: 'approve' })}
              >
                允许执行
              </antd.Button>
              <antd.Button
                size="small"
                icon={<antdIcons.ThunderboltOutlined />}
                disabled={isBusy}
                onClick={() => void handleDecide({ id: card.id, decision: 'approve_all' })}
              >
                本会话自动放行
              </antd.Button>
              <antd.Button
                size="small"
                danger
                icon={<antdIcons.CloseOutlined />}
                disabled={isBusy}
                onClick={() => void handleDecide({ id: card.id, decision: 'deny' })}
              >
                拒绝
              </antd.Button>
            </footer>
          </article>
        );
      })}
    </section>
  );
}
