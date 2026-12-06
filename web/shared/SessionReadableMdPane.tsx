/**
 * 积木 AI 轨迹抽屉「可读详情 (.md)」面板组件（归位 web/shared/）：
 * 1. 调用 GET ./api/sessions/:id/readable-md 拉取人类可读会话审计 Markdown 与分步注入系统提示词快照；
 * 2. 顶部展示相对落盘路径胶囊 +「复制路径」+「刷新」按钮；
 * 3. 中部以可折叠卡片区展示「本轮注入的系统提示词快照（N 步）」，点击某一步原地展开完整正文并支持一键复制；
 * 4. 主体复用 MarkdownBody 渲染审计 Markdown（关键变量表 + 工具入参 + 返回结果 + 最终回复）；
 * 5. 挂载方：web/shared/SessionLogDrawer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import type * as types from '../types/Types.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as inAppModal from './InAppContentModal.tsx';
import * as markdownBody from './MarkdownBody.tsx';

/** 运行态会话下可读详情后台静默刷新周期（2.5 秒）。 */
const LIVE_READABLE_POLL_MS = 2_500;

/** 可读详情 (.md) 面板组件属性契约。 */
export interface SessionReadableMdPaneProps {
  /** 目标 20 位会话唯一编号。 */
  readonly sessionId: string;
  /** 目标会话当前是否仍在运行中（驱动后台静默增量同步）。 */
  readonly isTargetRunning: boolean;
  /** 外部抽屉顶栏点击刷新按钮时递增的脉冲计数。 */
  readonly externalRefreshTick: number;
  /** 最新可读 Markdown 文本加载完成通知回调（供抽屉顶栏复制按钮复用）。 */
  readonly onMarkdownLoaded?: (input: {
    /** 对应 20 位会话编号。 */
    readonly sessionId: string;
    /** 已加载的审计 Markdown 全文。 */
    readonly markdown: string;
  }) => void;
}

/**
 * 构造单条系统提示词快照折叠卡片的稳定键名（内部辅助）。
 * @param item 系统提示词快照条目。
 * @returns 唯一步骤键字符串。
 */
function buildSnapshotKey(item: types.SessionPromptSnapshotItem): string {
  return `${String(item.step)}:${item.relPath}`;
}

/**
 * 判断两次可读详情接口响应内容是否完全一致（内部辅助，防止无变化重绘打断滚动）。
 * @param input 包含旧响应与新响应的单对象入参。
 * @returns 完全一致返回 true。
 */
function isSameReadablePayload(input: {
  /** 上一次已加载的可读详情响应。 */
  readonly prev: types.SessionReadableMdResponse | undefined;
  /** 最新拉取到的可读详情响应。 */
  readonly next: types.SessionReadableMdResponse;
}): boolean {
  const { prev, next } = input;
  if (prev === undefined) return false;
  if (prev.sessionId !== next.sessionId) return false;
  if (prev.relPath !== next.relPath) return false;
  if (prev.markdown !== next.markdown) return false;
  if (prev.promptSnapshots.length !== next.promptSnapshots.length) return false;

  for (let idx = 0; idx < next.promptSnapshots.length; idx += 1) {
    const prevItem = prev.promptSnapshots[idx];
    const nextItem = next.promptSnapshots[idx];
    if (prevItem === undefined || nextItem === undefined) return false;

    if (
      prevItem.step !== nextItem.step
      || prevItem.relPath !== nextItem.relPath
      || prevItem.charCount !== nextItem.charCount
      || prevItem.content !== nextItem.content
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 渲染单条可折叠系统提示词注入快照卡片（点击原地展开完整提示词正文并支持一键复制）。
 * @param props 快照条目、当前展开态、切换展开回调与复制回调。
 * @returns 单步提示词快照折叠卡片 JSX 元素。
 */
function PromptSnapshotCard(props: {
  /** 单步系统提示词快照数据。 */
  readonly item: types.SessionPromptSnapshotItem;
  /** 当前卡片是否处于展开态。 */
  readonly expanded: boolean;
  /** 点击切换展开/折叠回调。 */
  readonly onToggle: () => void;
  /** 点击一键复制提示词正文回调。 */
  readonly onCopyContent: (input: {
    /** 推理步数编号。 */
    readonly step: number;
    /** 完整提示词正文。 */
    readonly content: string;
  }) => void;
}): react.JSX.Element {
  const snap = props.item;
  let cardClass = 'jb-prompt-snap-card';
  if (props.expanded) {
    cardClass += ' is-expanded';
  }
  const hasContent = snap.content.length > 0;

  return (
    <div className={cardClass} data-expanded={props.expanded}>
      <div
        role="button"
        tabIndex={0}
        className="jb-prompt-snap-card__head"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            props.onToggle();
          }
        }}
      >
        <span className="jb-prompt-snap-card__caret" aria-hidden="true">
          {props.expanded && <antdIcons.DownOutlined />}
          {!props.expanded && <antdIcons.RightOutlined />}
        </span>
        <span className="jb-prompt-snap-card__step">第 {String(snap.step)} 步</span>
        <span className="jb-prompt-snap-card__path" title={snap.relPath}>
          {snap.relPath}
        </span>
        <span className="jb-prompt-snap-card__chars">{snap.charCount.toLocaleString()} 字符</span>
        <antd.Tooltip title="在应用内大窗查看本步系统提示词正文">
          <antd.Button
            size="small"
            type="text"
            className="jb-prompt-snap-card__copy"
            icon={<antdIcons.ExpandOutlined />}
            disabled={!hasContent}
            onClick={(ev) => {
              ev.stopPropagation();
              inAppModal.useInAppModalStore.getState().openMarkdown({
                title: `第 ${String(snap.step)} 步系统提示词 · ${snap.relPath}`,
                content: snap.content,
              });
            }}
          >
            弹窗查看
          </antd.Button>
        </antd.Tooltip>
        <antd.Tooltip title="复制本步完整系统提示词">
          <antd.Button
            size="small"
            type="text"
            className="jb-prompt-snap-card__copy"
            icon={<antdIcons.CopyOutlined />}
            disabled={!hasContent}
            onClick={(ev) => {
              ev.stopPropagation();
              props.onCopyContent({ step: snap.step, content: snap.content });
            }}
          >
            复制
          </antd.Button>
        </antd.Tooltip>
      </div>

      {props.expanded && (
        <div className="jb-prompt-snap-card__body">
          {hasContent && <pre className="jb-prompt-snap-card__pre">{snap.content}</pre>}
          {!hasContent && <div className="jb-prompt-snap-card__empty">本步提示词快照内容为空。</div>}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染轨迹抽屉「可读详情 (.md)」页签内容（路径胶囊 + 分步提示词折叠区 + 审计 Markdown 正文）。
 * 挂载方：web/shared/SessionLogDrawer.tsx。
 * @param props 目标会话编号、运行态标识、外部刷新计数与加载回调。
 * @returns 可读详情面板 JSX 元素。
 */
export function SessionReadableMdPane(props: SessionReadableMdPaneProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护可读详情加载态、折叠步骤状态与防乱序请求序号
  //==========================================================
  /** 服务端返回的可读 Markdown 与系统提示词快照响应。 */
  const [data, setData] = react.useState<types.SessionReadableMdResponse | undefined>(undefined);
  /** 非静默加载进行中状态。 */
  const [loading, setLoading] = react.useState<boolean>(false);
  /** 加载失败的可读中文错误信息。 */
  const [error, setError] = react.useState<string>('');
  /** 当前已展开查看的系统提示词步骤键映射。 */
  const [expandedMap, setExpandedMap] = react.useState<Record<string, true>>({});

  /** 递增请求序号引用，丢弃切会话或并发过期响应。 */
  const reqSeqRef = react.useRef<number>(0);
  /** 当前活跃会话编号引用。 */
  const activeSidRef = react.useRef<string>(props.sessionId);
  /** 组件挂载态标记引用。 */
  const mountedRef = react.useRef<boolean>(true);
  /** 最新已加载数据快照引用（供静默去重比较）。 */
  const latestDataRef = react.useRef<types.SessionReadableMdResponse | undefined>(undefined);
  /** 最新回调引用（避免把内联函数放进 effect 依赖引发重复拉取）。 */
  const onLoadedRef = react.useRef(props.onMarkdownLoaded);

  activeSidRef.current = props.sessionId;
  latestDataRef.current = data;
  onLoadedRef.current = props.onMarkdownLoaded;

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  //==========================================================
  //  2. 拉取可读审计 Markdown、处理切换重置与运行态后台静默同步
  //==========================================================
  const loadReadableMd = react.useCallback(async (input: {
    /** 目标 20 位会话编号。 */
    readonly targetSessionId: string;
    /** 是否静默拉取（静默失败不覆盖现有正文）。 */
    readonly silent: boolean;
  }): Promise<void> => {
    const cleanId = input.targetSessionId.trim();
    if (cleanId.length === 0) return;

    reqSeqRef.current += 1;
    const mySeq = reqSeqRef.current;
    if (!input.silent) {
      setLoading(true);
      setError('');
    }
    try {
      const res = await apiClient.fetchSessionReadableMd({
        sessionId: cleanId,
        silent: input.silent,
      });
      if (!mountedRef.current || reqSeqRef.current !== mySeq || activeSidRef.current !== cleanId) {
        return;
      }

      if (!isSameReadablePayload({ prev: latestDataRef.current, next: res })) {
        setData(res);
      }
      setError('');
      setLoading(false);
      if (onLoadedRef.current !== undefined) {
        onLoadedRef.current({ sessionId: cleanId, markdown: res.markdown });
      }
    } catch (err: unknown) {
      if (!mountedRef.current || reqSeqRef.current !== mySeq || activeSidRef.current !== cleanId) {
        return;
      }

      setLoading(false);
      if (!input.silent || latestDataRef.current === undefined) {
        setError(errorUtils.extractErrorMessage({ err, fallback: '加载可读审计详情失败' }));
      }
    }
  }, []);

  react.useEffect(() => {
    setData(undefined);
    setError('');
    setExpandedMap({});
    void loadReadableMd({ targetSessionId: props.sessionId, silent: false });
  }, [props.sessionId, loadReadableMd]);

  react.useEffect(() => {
    if (props.externalRefreshTick > 0) {
      void loadReadableMd({ targetSessionId: props.sessionId, silent: false });
    }
  }, [props.externalRefreshTick, props.sessionId, loadReadableMd]);

  react.useEffect(() => {
    if (!props.isTargetRunning || props.sessionId.trim().length === 0) return undefined;

    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      void loadReadableMd({ targetSessionId: props.sessionId, silent: true });
    }, LIVE_READABLE_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [props.isTargetRunning, props.sessionId, loadReadableMd]);

  //==========================================================
  //  3. 组装路径复制、提示词步骤折叠/全展及单步复制交互处理器
  //==========================================================
  const snapshots = react.useMemo(() => {
    if (data === undefined) return [];

    return data.promptSnapshots;
  }, [data]);

  const handleCopyPath = (): void => {
    if (data === undefined || data.relPath.trim().length === 0) return;

    void clipboardUtils.copyTextSafe({ text: data.relPath }).then((ok) => {
      if (ok) {
        void antdMsg.success('已复制审计 Markdown 相对路径');
        return;
      }
      void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
    });
  };

  const handleCopyPromptContent = (input: {
    /** 推理步数编号。 */
    readonly step: number;
    /** 完整提示词正文。 */
    readonly content: string;
  }): void => {
    void clipboardUtils.copyTextSafe({ text: input.content }).then((ok) => {
      if (ok) {
        void antdMsg.success(`已复制第 ${String(input.step)} 步系统提示词`);
        return;
      }
      void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
    });
  };

  const handleToggleStep = (snapKey: string): void => {
    setExpandedMap((prev) => {
      const next: Record<string, true> = { ...prev };
      if (next[snapKey] === true) {
        delete next[snapKey];
        return next;
      }
      next[snapKey] = true;
      return next;
    });
  };

  const handleExpandAllSteps = (): void => {
    const next: Record<string, true> = {};
    for (const item of snapshots) {
      next[buildSnapshotKey(item)] = true;
    }
    setExpandedMap(next);
  };

  const handleCollapseAllSteps = (): void => {
    setExpandedMap({});
  };

  //==========================================================
  //  4. 渲染路径胶囊栏、系统提示词快照折叠区与主体 Markdown 审计文档
  //==========================================================
  let relPathText = '';
  let markdownText = '';
  if (data !== undefined) {
    relPathText = data.relPath.trim();
    markdownText = data.markdown;
  }
  let pathDisplay = '尚未生成相对落盘路径';
  if (relPathText.length > 0) {
    pathDisplay = relPathText;
  }

  return (
    <div className="jb-readable-md" aria-label="会话可读审计详情">
      <div className="jb-readable-md__bar">
        <span className="jb-mono-chip jb-readable-md__path" title={pathDisplay}>
          <antdIcons.FileMarkdownOutlined className="jb-icon-cyan" />
          <span className="jb-readable-md__path-text">{pathDisplay}</span>
        </span>
        <div className="jb-readable-md__bar-actions">
          <antd.Button
            size="small"
            icon={<antdIcons.CopyOutlined />}
            disabled={relPathText.length === 0}
            onClick={handleCopyPath}
          >
            复制路径
          </antd.Button>
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={loading}
            onClick={() => void loadReadableMd({ targetSessionId: props.sessionId, silent: false })}
          >
            刷新
          </antd.Button>
        </div>
      </div>

      {error.length > 0 && (
        <antd.Alert
          type="error"
          showIcon
          message="加载可读详情失败"
          description={error}
          action={
            <antd.Button
              size="small"
              onClick={() => void loadReadableMd({ targetSessionId: props.sessionId, silent: false })}
            >
              重试
            </antd.Button>
          }
        />
      )}

      {loading && data === undefined && (
        <div className="jb-pending-card">
          <antd.Spin size="small" />
          <span>正在加载可读详情 (.md)…</span>
        </div>
      )}

      {data !== undefined && (
        <>
          <section className="jb-prompt-snapshots" aria-label="本轮注入的系统提示词快照">
            <div className="jb-prompt-snapshots__head">
              <div className="jb-prompt-snapshots__title">
                <antdIcons.FileTextOutlined className="jb-icon-cyan" />
                <span>本轮注入的系统提示词快照（{String(snapshots.length)} 步）</span>
              </div>
              {snapshots.length > 1 && (
                <div className="jb-prompt-snapshots__actions">
                  <antd.Button size="small" type="text" onClick={handleExpandAllSteps}>
                    全部展开
                  </antd.Button>
                  <antd.Button size="small" type="text" onClick={handleCollapseAllSteps}>
                    全部收起
                  </antd.Button>
                </div>
              )}
            </div>

            {snapshots.length === 0 && (
              <div className="jb-prompt-snapshots__empty">暂无分步系统提示词快照记录。</div>
            )}

            {snapshots.length > 0 && (
              <div className="jb-prompt-snapshots__list">
                {snapshots.map((item) => {
                  const snapKey = buildSnapshotKey(item);
                  return (
                    <PromptSnapshotCard
                      key={snapKey}
                      item={item}
                      expanded={expandedMap[snapKey] === true}
                      onToggle={() => handleToggleStep(snapKey)}
                      onCopyContent={handleCopyPromptContent}
                    />
                  );
                })}
              </div>
            )}
          </section>

          <section className="jb-readable-md__body" aria-label="人类可读审计正文">
            {markdownText.trim().length > 0 && (
              <markdownBody.MarkdownBody markdownText={markdownText} sessionId={props.sessionId} />
            )}
            {markdownText.trim().length === 0 && (
              <div className="jb-empty-hint">当前会话尚未生成可读审计 Markdown 正文。</div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
