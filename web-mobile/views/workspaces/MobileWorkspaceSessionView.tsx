/**
 * 积木 AI 独立手机端工作区二级全屏多轮对话与新对话详情页：
 * 1. 顶部操作栏提供「← 返回目录」、点击改名短标题、「树形轨迹」全屏 5 层轨迹按钮与「⋯」更多操作；
 * 2. 新对话态（selectedNodeId 为空）呈现简洁空引导，底部选择 Bot 与模型后直接发出开启新根会话；
 * 3. 已有会话态呈现完整多轮消息流（配对折叠工具卡 + 触控 SVG 画布 + 32px 运行胶囊）与「最后活跃 HH:mm:ss · N 步」；
 * 4. 挂载方：web-mobile/views/workspaces/MobileWorkspacesView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as chatTurnCards from '../../shared/ChatTurnCards.tsx';
import * as mobileBottomSheet from '../../shared/MobileBottomSheet.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as sessionLogStoreMod from '../../stores/SessionLogStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as forkSheetMod from './MobileWorkspaceForkSheet.tsx';
import * as sessionComposerMod from './MobileWorkspaceSessionComposer.tsx';
import * as sessionDetailHook from './useWorkspaceSessionDetail.ts';
import * as treeHelper from './WorkspaceTreeHelper.ts';

/** 节点运行状态到展示文案与 Tag 色彩的查表映射。 */
const STATE_BADGE_MAP: Readonly<
  Record<types.SessionState, { readonly label: string; readonly color: string }>
> = {
  running: { label: '运行中', color: 'processing' },
  done: { label: '已完成', color: 'success' },
  stopped: { label: '已停止', color: 'warning' },
  failed: { label: '失败', color: 'error' },
  idle: { label: '空闲', color: 'default' },
  archived: { label: '已删除', color: 'default' },
};

/**
 * 渲染手机端工作区二级全屏对话页面。
 * 挂载方：web-mobile/views/workspaces/MobileWorkspacesView.tsx。
 * @returns 工作区全屏多轮对话 JSX 元素。
 */
export function MobileWorkspaceSessionView(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅工作区、会话地图与轨迹状态，同步拉取单会话多轮详情
  //==========================================================
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const mapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);
  const selectedNodeId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedNodeId);
  const exitSessionView = workspaceStoreMod.useWorkspaceStore((state) => state.exitSessionView);
  const patchSession = workspaceStoreMod.useWorkspaceStore((state) => state.patchSession);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);
  const openSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.openSessionLog);

  const bots = botStoreMod.useBotStore((state) => state.bots);

  const selectedWs = react.useMemo(() => {
    return workspaces.find((item) => item.id === selectedWorkspaceId);
  }, [workspaces, selectedWorkspaceId]);

  const selectedNode = react.useMemo(() => {
    if (mapSnapshot === undefined || selectedNodeId.length === 0) return undefined;

    return mapSnapshot.nodes.find((item) => item.id === selectedNodeId);
  }, [mapSnapshot, selectedNodeId]);

  let defaultBotId = '';
  let wsDisplayName = selectedWorkspaceId;
  if (selectedWs !== undefined) {
    defaultBotId = selectedWs.defaultBotId;
    wsDisplayName = selectedWs.name;
  }

  const sessionDetail = sessionDetailHook.useWorkspaceSessionDetail({
    workspaceId: selectedWorkspaceId,
    defaultBotId,
    selectedSessionId: selectedNodeId,
    node: selectedNode,
  });

  const [moreMenuOpen, setMoreMenuOpen] = react.useState<boolean>(false);
  const [forkSheetOpen, setForkSheetOpen] = react.useState<boolean>(false);
  const [renameModalOpen, setRenameModalOpen] = react.useState<boolean>(false);
  const [renameDraft, setRenameDraft] = react.useState<string>('');
  const [renameSaving, setRenameSaving] = react.useState<boolean>(false);
  const [stopping, setStopping] = react.useState<boolean>(false);

  const scrollBodyRef = react.useRef<HTMLDivElement | null>(null);

  react.useEffect(() => {
    const el = scrollBodyRef.current;
    if (el === null) return;

    el.scrollTop = el.scrollHeight;
  }, [sessionDetail.selectedId, sessionDetail.turnItems.length, sessionDetail.optimisticTurns.length]);

  //==========================================================
  //  2. 处理重命名、停跑、归档恢复与打开 5 层树形轨迹弹层
  //==========================================================
  const handleCopyText = (text: string, label: string): void => {
    void clipboardUtils.copyTextSafe({ text }).then((ok) => {
      if (ok) {
        void antdMsg.success(`已复制${label}`);
      }
    });
  };

  const handleOpenTrace = (): void => {
    if (sessionDetail.selectedId.length === 0) return;

    void openSessionLog({
      sessionId: sessionDetail.selectedId,
      viewMode: 'timeline',
      model: sessionDetail.displayModel,
      isRunning: sessionDetail.isRunning,
    });
  };

  const handleOpenRename = (): void => {
    setMoreMenuOpen(false);
    setRenameDraft(sessionDetail.displayTitle);
    setRenameModalOpen(true);
  };

  const handleSaveRename = async (): Promise<void> => {
    if (sessionDetail.selectedId.length === 0) return;

    const clean = renameDraft.trim();
    if (clean.length === 0) {
      void antdMsg.warning('会话标题不能为空');
      return;
    }
    setRenameSaving(true);
    try {
      await patchSession({ sessionId: sessionDetail.selectedId, title: clean });
      void antdMsg.success('已更新会话标题');
      setRenameModalOpen(false);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '重命名失败' }));
    } finally {
      setRenameSaving(false);
    }
  };

  const handleStopRunning = async (): Promise<void> => {
    if (sessionDetail.selectedId.length === 0 || stopping) return;

    setMoreMenuOpen(false);
    setStopping(true);
    try {
      await apiClient.stopSession({ sessionId: sessionDetail.selectedId });
      void antdMsg.success('已请求停止会话执行');
      void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: true });
      void loadWorkspaces({ silent: true });
      sessionDetail.retryLoadDetail();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '停止会话失败' }));
    } finally {
      setStopping(false);
    }
  };

  const handleToggleArchive = async (nextArchived: boolean): Promise<void> => {
    if (sessionDetail.selectedId.length === 0) return;

    setMoreMenuOpen(false);
    try {
      await patchSession({ sessionId: sessionDetail.selectedId, archived: nextArchived });
      let tip = '已恢复会话';
      if (nextArchived) {
        tip = '已移入已删除归档';
      }
      void antdMsg.success(tip);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新状态失败' }));
    }
  };

  //==========================================================
  //  3. 组装顶栏、空白新对话态或完整多轮对话流 + 底部输入区
  //==========================================================
  const isNewDraft = sessionDetail.selectedId.length === 0;
  let headerTitle = '新对话';
  if (!isNewDraft) {
    headerTitle = sessionDetail.displayTitle;
  }

  let botSummaryName = '默认助手';
  let botSummaryModel = '';
  let fallbackLookupBotId = defaultBotId;
  if (fallbackLookupBotId.length === 0 && bots[0] !== undefined) {
    fallbackLookupBotId = bots[0].id;
  }
  const fallbackBot = bots.find((b) => b.id === fallbackLookupBotId);
  if (fallbackBot !== undefined) {
    botSummaryName = fallbackBot.name;
    botSummaryModel = fallbackBot.model;
  }

  const stateMeta = STATE_BADGE_MAP[sessionDetail.effectiveState];
  let attribution: botAttrUtils.BotAttributionInfo | undefined;
  let isNodeArchived = sessionDetail.isArchived;
  if (selectedNode !== undefined) {
    attribution = botAttrUtils.resolveBotAttribution({ node: selectedNode });
    isNodeArchived = treeHelper.isNodeArchived(selectedNode);
  }

  let composerBotId = sessionDetail.resolvedBotId;
  let composerBotDefaultModel = sessionDetail.botDefaultModel;
  let composerDisplayModel = sessionDetail.displayModel;
  let sheetBotName = sessionDetail.botDisplayName;
  if (isNewDraft) {
    composerBotId = defaultBotId;
    composerBotDefaultModel = botSummaryModel;
    composerDisplayModel = botSummaryModel;
    sheetBotName = botSummaryName;
  }

  return (
    <section className="jb-m-ws-session-view" aria-label="工作区会话多轮对话页">
      <header className="jb-m-ws-session-head">
        <button
          type="button"
          className="jb-m-ws-back-btn"
          onClick={exitSessionView}
        >
          <antdIcons.LeftOutlined />
          <span>目录</span>
        </button>

        <button
          type="button"
          className="jb-m-ws-session-title-btn"
          disabled={isNewDraft}
          onClick={handleOpenRename}
        >
          <span className="jb-m-ws-session-title-text">{headerTitle}</span>
          {!isNewDraft && <antdIcons.EditOutlined className="jb-m-ws-session-title-edit" />}
        </button>

        {!isNewDraft && (
          <div className="jb-m-ws-session-head__actions">
            <antd.Button
              size="small"
              icon={<antdIcons.BranchesOutlined />}
              onClick={handleOpenTrace}
            >
              轨迹
            </antd.Button>
            <button
              type="button"
              className="jb-m-icon-btn"
              aria-label="更多会话操作"
              onClick={() => setMoreMenuOpen(true)}
            >
              <antdIcons.MoreOutlined />
            </button>
          </div>
        )}
      </header>

      {!isNewDraft && (
        <div className="jb-m-ws-session-meta">
          <antd.Tag color={stateMeta.color} className="jb-tag-tight">
            {stateMeta.label}
          </antd.Tag>
          {sessionDetail.displayModel.length > 0 && (
            <span className="jb-mono-chip">
              {formatUtils.formatCompactModelName({ model: sessionDetail.displayModel })}
            </span>
          )}
          <span className="jb-m-ws-session-meta__activity">
            {sessionDetail.activityLabel} · {String(sessionDetail.shownSteps)} 步
          </span>
          {attribution !== undefined && attribution.isMulti && (
            <span className="jb-mono-chip">{attribution.compactLabel}</span>
          )}
        </div>
      )}

      {!isNewDraft && sessionDetail.isArchived && (
        <div className="jb-m-alert-wrap">
          <antd.Alert
            type="warning"
            showIcon
            message="该会话已移入已删除归档，当前仅只读查看"
            action={
              <antd.Button size="small" onClick={() => void handleToggleArchive(false)}>
                恢复
              </antd.Button>
            }
          />
        </div>
      )}

      <div ref={scrollBodyRef} className="jb-m-ws-session-body">
        {isNewDraft && (
          <div className="jb-m-welcome">
            <div className="jb-m-welcome__avatar">
              <antdIcons.AppstoreOutlined />
            </div>
            <h2 className="jb-m-welcome__title">开启工作区新对话</h2>
            <p className="jb-m-welcome__desc">
              当前工作区：<code>{wsDisplayName}</code>（<code>{selectedWorkspaceId}</code>）。
              在底部选择执行机器人与模型后发送消息，即可创建独立根会话并实时追踪 5 层执行轨迹。
            </p>
          </div>
        )}

        {!isNewDraft && sessionDetail.loadingDetail && sessionDetail.turnItems.length === 0 && (
          <div className="jb-m-center-state">
            <antd.Spin size="small" />
            <span>正在加载会话多轮历史记录…</span>
          </div>
        )}

        {!isNewDraft && sessionDetail.detailError.length > 0 && (
          <antd.Alert
            type="error"
            showIcon
            message="加载会话详情失败"
            description={sessionDetail.detailError}
            action={
              <antd.Button size="small" onClick={sessionDetail.retryLoadDetail}>
                重试
              </antd.Button>
            }
          />
        )}

        {!isNewDraft && sessionDetail.turnItems.map((item) => {
          const clockStr = formatUtils.formatClockTime({ timestampMs: item.timestamp });

          if (item.role === 'user') {
            return (
              <chatTurnCards.UserTurnCard
                key={item.id}
                markdownText={item.text}
                clockStr={clockStr}
                footerExtra={
                  item.text.trim().length > 0 && (
                    <button
                      type="button"
                      className="jb-turn__foot-btn"
                      onClick={() => handleCopyText(item.text, '用户消息')}
                    >
                      <antdIcons.CopyOutlined />
                      <span>复制</span>
                    </button>
                  )
                }
              />
            );
          }

          if (item.role === 'toolResult') {
            let statusLabel = '工具返回';
            let statusColor = 'cyan';
            if (item.isError) {
              statusLabel = '工具报错';
              statusColor = 'error';
            }
            let callLabel = '';
            if (item.toolCallId !== undefined && item.toolCallId.trim().length > 0) {
              callLabel = `#${item.toolCallId.trim()}`;
            }
            return (
              <chatTurnCards.ToolResultTurnCard
                key={item.id}
                statusLabel={statusLabel}
                statusTagColor={statusColor}
                callLabel={callLabel}
                clockStr={clockStr}
                isError={item.isError}
                text={item.text}
              />
            );
          }

          const hasBody = item.text.trim().length > 0;
          const hasTools = item.pairedTools.length > 0;
          if (!hasBody && !hasTools) return null;

          let errLabel: string | undefined;
          let errColor: string | undefined;
          if (item.isError) {
            errLabel = '异常';
            errColor = 'error';
          }

          let footerClockNode: react.ReactNode;
          if (clockStr.length > 0) {
            footerClockNode = <span>{clockStr}</span>;
          }

          return (
            <chatTurnCards.AssistantTurnCard
              key={item.id}
              botName={sessionDetail.botDisplayName}
              model={formatUtils.formatCompactModelName({ model: sessionDetail.displayModel })}
              modelTitle={sessionDetail.displayModel}
              statusTagLabel={errLabel}
              statusTagColor={errColor}
              tools={item.pairedTools}
              markdownText={item.text}
              headActions={
                hasBody && (
                  <button
                    type="button"
                    className="jb-turn__foot-btn jb-turn__foot-btn--icon"
                    aria-label="复制助手回复"
                    onClick={() => handleCopyText(item.text, '助手回复')}
                  >
                    <antdIcons.CopyOutlined />
                  </button>
                )
              }
              footerContent={footerClockNode}
            />
          );
        })}

        {!isNewDraft && sessionDetail.optimisticTurns.map((opt) => (
          <chatTurnCards.UserTurnCard
            key={opt.id}
            markdownText={opt.text}
            clockStr={formatUtils.formatClockTime({ timestampMs: opt.timestamp })}
          />
        ))}

        {!isNewDraft && sessionDetail.isRunning && (
          <chatTurnCards.RunningStatusTurnCard
            ariaLabel="工作区会话正在运行"
            model={formatUtils.formatCompactModelName({ model: sessionDetail.displayModel })}
            fallbackLabel={sessionDetail.botDisplayName}
            modelTitle={`${sessionDetail.displayModel} · ${String(sessionDetail.shownSteps)} 步`}
            actions={
              <>
                <button
                  type="button"
                  className="jb-running-turn__icon-btn"
                  aria-label="查看实时轨迹"
                  onClick={handleOpenTrace}
                >
                  <antdIcons.ProfileOutlined />
                </button>
                <button
                  type="button"
                  className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
                  aria-label="停止生成"
                  disabled={stopping}
                  onClick={() => void handleStopRunning()}
                >
                  <span className="jb-running-turn__stop-sq" aria-hidden="true" />
                </button>
              </>
            }
          />
        )}
      </div>

      <sessionComposerMod.MobileWorkspaceSessionComposer
        workspaceId={selectedWorkspaceId}
        selectedSessionId={sessionDetail.selectedId}
        resolvedBotId={composerBotId}
        botDefaultModel={composerBotDefaultModel}
        displayModel={composerDisplayModel}
        isArchived={!isNewDraft && sessionDetail.isArchived}
        baselineTranscriptLen={sessionDetail.baselineTranscriptLen}
        onAppendAccepted={sessionDetail.markAppendAccepted}
      />

      <mobileBottomSheet.MobileBottomSheet
        open={moreMenuOpen}
        title="会话操作"
        subtitle={`#${sessionDetail.selectedId.slice(-8)} · ${sheetBotName}`}
        onClose={() => setMoreMenuOpen(false)}
      >
        <div className="jb-m-action-sheet">
          <button
            type="button"
            className="jb-m-action-sheet__btn"
            onClick={handleOpenRename}
          >
            <antdIcons.EditOutlined />
            <span>重命名会话</span>
          </button>

          {!isNodeArchived && (
            <button
              type="button"
              className="jb-m-action-sheet__btn"
              onClick={() => {
                setMoreMenuOpen(false);
                setForkSheetOpen(true);
              }}
            >
              <antdIcons.ForkOutlined />
              <span>从此节点分叉新分支</span>
            </button>
          )}

          {sessionDetail.isRunning && (
            <button
              type="button"
              className="jb-m-action-sheet__btn is-danger"
              onClick={() => void handleStopRunning()}
            >
              <antdIcons.StopOutlined />
              <span>停止模型生成</span>
            </button>
          )}

          {!isNodeArchived && (
            <button
              type="button"
              className="jb-m-action-sheet__btn is-danger"
              onClick={() => void handleToggleArchive(true)}
            >
              <antdIcons.DeleteOutlined />
              <span>删除（移入已删除）</span>
            </button>
          )}

          {isNodeArchived && (
            <button
              type="button"
              className="jb-m-action-sheet__btn is-primary"
              onClick={() => void handleToggleArchive(false)}
            >
              <antdIcons.UndoOutlined />
              <span>恢复会话</span>
            </button>
          )}
        </div>
      </mobileBottomSheet.MobileBottomSheet>

      <antd.Modal
        title="重命名会话"
        open={renameModalOpen}
        onCancel={() => setRenameModalOpen(false)}
        confirmLoading={renameSaving}
        okText="保存标题"
        cancelText="取消"
        width="90vw"
        onOk={() => void handleSaveRename()}
      >
        <div className="jb-m-modal-form">
          <antd.Input
            value={renameDraft}
            maxLength={80}
            placeholder="输入简短清晰的会话标题…"
            onChange={(ev) => setRenameDraft(ev.target.value)}
          />
        </div>
      </antd.Modal>

      <forkSheetMod.MobileWorkspaceForkSheet
        open={forkSheetOpen}
        workspaceId={selectedWorkspaceId}
        defaultBotId={defaultBotId}
        sourceSessionId={sessionDetail.selectedId}
        sourceTitle={sessionDetail.displayTitle}
        defaultBotGuess={sessionDetail.resolvedBotId}
        onClose={() => setForkSheetOpen(false)}
      />
    </section>
  );
}
