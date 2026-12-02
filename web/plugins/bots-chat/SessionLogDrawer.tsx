/**
 * 积木 AI 右侧单会话完整执行轨迹日志抽屉组件：
 * 点击对话流内任意消息后滑出，拉取并按标签着色展示该 20 位会话切片日志的完整后端执行轨迹。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as chatStoreMod from '../../stores/ChatStore.ts';

/** 抽屉开启且会话尚在运行时的日志自动刷新间隔（1.5 秒）。 */
const LIVE_LOG_POLL_MS = 1500;

/**
 * 依据竖线日志标签返回高亮样式后缀类名。
 * @param input 包含单行日志文本的入参。
 * @returns 日志行展示类名。
 */
function resolveLogLineClass(input: { readonly line: string }): string {
  const line = input.line;
  if (line.includes('[ERROR]') || line.includes('失败') || line.includes('error')) {
    return 'jb-log-line jb-log-line--err';
  }
  if (line.includes('[HTTP]')) return 'jb-log-line jb-log-line--http';
  if (line.includes('[EMIT]') || line.includes('[HANDLE]')) return 'jb-log-line jb-log-line--event';
  if (line.includes('[CALL]') || line.includes('[READ]')) return 'jb-log-line jb-log-line--call';

  return 'jb-log-line';
}

/**
 * 渲染右侧单会话 20 位 ID 执行轨迹日志查看抽屉。
 * @returns 右侧轨迹日志抽屉 JSX 元素。
 */
export function SessionLogDrawer(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const open = chatStoreMod.useChatStore((state) => state.logDrawerOpen);
  const sessionId = chatStoreMod.useChatStore((state) => state.logTargetSessionId);
  const logPath = chatStoreMod.useChatStore((state) => state.logPath);
  const logLines = chatStoreMod.useChatStore((state) => state.logLines);
  const loadingLog = chatStoreMod.useChatStore((state) => state.loadingLog);
  const logError = chatStoreMod.useChatStore((state) => state.logError);
  const runningTurns = chatStoreMod.useChatStore((state) => state.runningTurns);
  const refreshSessionLog = chatStoreMod.useChatStore((state) => state.refreshSessionLog);
  const closeSessionLog = chatStoreMod.useChatStore((state) => state.closeSessionLog);

  const isTargetRunning = sessionId.length > 0 && runningTurns[sessionId] !== undefined;

  react.useEffect(() => {
    if (!open || !isTargetRunning) return undefined;

    const timerId = window.setInterval(() => {
      void refreshSessionLog({ silent: true });
    }, LIVE_LOG_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [open, isTargetRunning, refreshSessionLog]);

  return (
    <antd.Drawer
      title={
        <div className="jb-session-log__title">
          <antdIcons.ProfileOutlined style={{ color: 'var(--jb-cyan)' }} />
          <span>执行轨迹日志</span>
          {isTargetRunning && <antd.Tag color="processing">实时追踪中</antd.Tag>}
        </div>
      }
      placement="right"
      size={540}
      open={open}
      onClose={closeSessionLog}
      extra={
        <antd.Space size={6}>
          <antd.Button
            size="small"
            icon={<antdIcons.CopyOutlined />}
            disabled={logLines.length === 0}
            onClick={() => {
              void navigator.clipboard.writeText(logLines.join('\n')).then(() => {
                void antdMsg.success('已复制完整会话轨迹日志');
              });
            }}
          >
            复制日志
          </antd.Button>
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={loadingLog}
            onClick={() => void refreshSessionLog({ silent: false })}
          >
            刷新
          </antd.Button>
        </antd.Space>
      }
    >
      <div className="jb-session-log">
        <div className="jb-session-log__meta">
          <span className="jb-mono-chip">会话 ID：{sessionId}</span>
          <span className="jb-mono-chip">行数：{String(logLines.length)}</span>
        </div>

        {logPath.length > 0 && (
          <div className="jb-settings-kv" title={logPath}>
            切片文件：{logPath}
          </div>
        )}

        {logError.length > 0 && (
          <antd.Alert type="error" showIcon message="加载轨迹日志失败" description={logError} />
        )}

        {loadingLog && logLines.length === 0 && (
          <div className="jb-pending-card">
            <antd.Spin size="small" />
            <span>正在从服务端读取执行轨迹…</span>
          </div>
        )}

        {!loadingLog && logLines.length === 0 && logError.length === 0 && (
          <div className="jb-empty-hint">
            当前会话尚未产生切片日志记录（或在启用日志落盘前已执行完毕）。
          </div>
        )}

        {logLines.length > 0 && (
          <div className="jb-session-log__lines" role="log" aria-label="单会话执行轨迹日志">
            {logLines.map((lineText, idx) => (
              <div key={`${String(idx)}-${lineText.slice(0, 24)}`} className={resolveLogLineClass({ line: lineText })}>
                <span className="jb-log-line__no">{String(idx + 1).padStart(3, ' ')}</span>
                <span className="jb-log-line__text">{lineText}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </antd.Drawer>
  );
}
