/**
 * 积木 AI 「工作区」导航页主视图组件（WorkspacesView）：
 * 1. 左侧呈现工作区列表侧边栏（+ 移动端抽屉），右侧呈现顶部上下文栏与工作区树形会话地图；
 * 2. 顶部上下文栏支持新建根会话、切换「工作区文件」安全浏览抽屉与手动刷新；
 * 3. 与机器人「对话流」视图平级正交切换，共用统一 Execution Trace SessionLogDrawer。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as wsHelper from '../../stores/WorkspaceStoreHelper.ts';
import * as filesDrawer from './WorkspaceFilesDrawer.tsx';
import * as mapPanel from './WorkspaceMapPanel.tsx';
import * as wsSidebar from './WorkspaceSidebar.tsx';

/** 工作区主视图组件属性。 */
export interface WorkspacesViewProps {
  readonly mobileSidebarOpen: boolean;          /** 窄屏模式下工作区侧栏抽屉开关 */
  readonly onCloseMobileSidebar: () => void;    /** 关闭窄屏侧栏抽屉回调 */
}

/**
 * 渲染工作区导航页主双栏界面与新建根会话弹窗。
 * @param props 工作区主视图属性。
 * @returns 工作区主界面 JSX 元素。
 */
export function WorkspacesView(props: WorkspacesViewProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [newRootOpen, setNewRootOpen] = react.useState<boolean>(false);
  const [rootText, setRootText] = react.useState<string>('');
  const [rootKind, setRootKind] = react.useState<'front' | 'work'>('front');
  const [rootBotId, setRootBotId] = react.useState<string>('');
  const [rootModel, setRootModel] = react.useState<string>('');
  const [submittingRoot, setSubmittingRoot] = react.useState<boolean>(false);
  const [rootError, setRootError] = react.useState<string>('');
  const rootSubmitLockRef = react.useRef<boolean>(false);

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const models = botStoreMod.useBotStore((state) => state.models);
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const mapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);
  const loadingMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadingMap);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const openFilesDrawer = workspaceStoreMod.useWorkspaceStore((state) => state.openFilesDrawer);
  const startOrForkSession = workspaceStoreMod.useWorkspaceStore((state) => state.startOrForkSession);

  const selectedWs = react.useMemo(() => {
    return workspaces.find((item) => item.id === selectedWorkspaceId);
  }, [workspaces, selectedWorkspaceId]);

  let wsTitle = '工作区';
  let wsRelPath = '';
  let defaultBotId = '';
  let runningCount = 0;
  if (selectedWs !== undefined) {
    wsTitle = selectedWs.name;
    wsRelPath = selectedWs.rootRelPath;
    defaultBotId = selectedWs.defaultBotId;
    runningCount = selectedWs.runningCount;
  }
  if (mapSnapshot !== undefined && mapSnapshot.workspaceId === selectedWorkspaceId) {
    runningCount = mapSnapshot.nodes.filter((n) => n.state === 'running').length;
  }

  const botOptions = react.useMemo(() => {
    return bots.map((bot) => ({ value: bot.id, label: `${bot.name} (${bot.id})` }));
  }, [bots]);

  const modelOptions = react.useMemo(() => {
    const out: Array<{ readonly value: string; readonly label: string }> = [
      { value: '', label: '使用机器人默认模型' },
    ];
    for (const item of models) {
      out.push({ value: item.id, label: item.id });
    }
    return out;
  }, [models]);

  const handleOpenNewRoot = (): void => {
    let fallbackBot = defaultBotId;
    if (fallbackBot.length === 0 && bots[0] !== undefined) {
      fallbackBot = bots[0].id;
    }
    setRootText('');
    setRootKind('front');
    setRootBotId(fallbackBot);
    setRootModel('');
    setRootError('');
    setNewRootOpen(true);
  };

  const handleSubmitNewRoot = async (): Promise<void> => {
    const cleanText = rootText.trim();
    if (cleanText.length === 0 || selectedWorkspaceId.length === 0) {
      if (cleanText.length === 0) {
        setRootError('请输入首条任务或对话指令');
      }
      return;
    }
    if (rootSubmitLockRef.current || submittingRoot) return;

    rootSubmitLockRef.current = true;
    setSubmittingRoot(true);
    setRootError('');
    try {
      const started = await startOrForkSession({
        workspaceId: selectedWorkspaceId,
        text: cleanText,
        kind: rootKind,
        botId: rootBotId,
        model: rootModel,
      });
      setNewRootOpen(false);
      void antdMsg.success(`已在工作区开启新会话 #${started.sessionId.slice(-4)}`);
    } catch (err: unknown) {
      setRootError(wsHelper.readWorkspaceErrorText({ err }));
    } finally {
      rootSubmitLockRef.current = false;
      setSubmittingRoot(false);
    }
  };

  const handleRefreshWorkspace = (): void => {
    void loadWorkspaces({ silent: false }).then((activeId) => {
      if (activeId.length > 0) {
        void loadWorkspaceMap({ workspaceId: activeId, silent: false });
      }
    });
  };

  let selectedRootBot: string | undefined;
  if (rootBotId.length > 0) {
    selectedRootBot = rootBotId;
  }

  return (
    <div className="jb-workspace">
      <aside className="jb-sidebar" aria-label="工作区侧边栏">
        <wsSidebar.WorkspaceSidebar />
      </aside>

      <antd.Drawer
        title="工作区列表"
        placement="left"
        size={288}
        open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
        <wsSidebar.WorkspaceSidebar onAfterSelect={props.onCloseMobileSidebar} />
      </antd.Drawer>

      <main className="jb-chat-stage" aria-label="工作区树形会话主舞台">
        <header className="jb-context-bar jb-ws-context-bar">
          <div className="jb-context-bar__bot">
            <antdIcons.FolderOpenOutlined style={{ color: 'var(--jb-cyan)', fontSize: 16 }} />
            <span className="jb-context-bar__bot-name">{wsTitle}</span>
            {selectedWorkspaceId.length > 0 && <span className="jb-mono-chip">{selectedWorkspaceId}</span>}
            {wsRelPath.length > 0 && (
              <span className="jb-mono-chip" title="工作区相对隔离目录">
                workspaces/{wsRelPath}
              </span>
            )}
            {defaultBotId.length > 0 && (
              <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
                默认 Bot：{defaultBotId}
              </antd.Tag>
            )}
          </div>

          <div className="jb-ws-context-bar__actions">
            {runningCount > 0 && (
              <antd.Tag color="processing" style={{ marginInlineEnd: 0 }}>
                运行中 {String(runningCount)} 路
              </antd.Tag>
            )}
            <antd.Button
              type="primary"
              size="small"
              icon={<antdIcons.PlusOutlined />}
              disabled={selectedWorkspaceId.length === 0}
              onClick={handleOpenNewRoot}
            >
              新建根会话
            </antd.Button>
            <antd.Button
              size="small"
              icon={<antdIcons.FolderOutlined />}
              disabled={selectedWorkspaceId.length === 0}
              onClick={openFilesDrawer}
            >
              工作区文件
            </antd.Button>
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={loadingMap}
              disabled={selectedWorkspaceId.length === 0}
              onClick={handleRefreshWorkspace}
            >
              刷新
            </antd.Button>
          </div>
        </header>

        <mapPanel.WorkspaceMapPanel
          workspaceId={selectedWorkspaceId}
          defaultBotId={defaultBotId}
          onOpenNewRoot={handleOpenNewRoot}
        />
      </main>

      <filesDrawer.WorkspaceFilesDrawer />

      <antd.Modal
        title={`在工作区「${wsTitle}」新建根会话`}
        open={newRootOpen}
        closable={!submittingRoot}
        maskClosable={!submittingRoot}
        cancelButtonProps={{ disabled: submittingRoot }}
        onCancel={() => {
          if (!submittingRoot) {
            setNewRootOpen(false);
          }
        }}
        onOk={() => void handleSubmitNewRoot()}
        confirmLoading={submittingRoot}
        okText="创建并运行"
        cancelText="取消"
      >
        <div className="jb-ws-modal-form">
          {rootError.length > 0 && <antd.Alert type="error" showIcon message={rootError} />}
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">会话类型</label>
            <antd.Segmented
              disabled={submittingRoot}
              value={rootKind}
              options={[
                { label: '前台对话主干 (front)', value: 'front' },
                { label: '后台工作分支 (work)', value: 'work' },
              ]}
              onChange={(val) => {
                if (val === 'front' || val === 'work') {
                  setRootKind(val);
                }
              }}
            />
          </div>
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">执行机器人</label>
            <antd.Select
              disabled={submittingRoot}
              value={selectedRootBot}
              placeholder="选择执行 Bot"
              options={botOptions}
              onChange={(val) => {
                if (typeof val === 'string') {
                  setRootBotId(val);
                }
              }}
            />
          </div>
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">指定模型（可选）</label>
            <antd.Select
              disabled={submittingRoot}
              showSearch={{ optionFilterProp: 'label' }}
              value={rootModel}
              options={modelOptions}
              onChange={(val) => {
                if (typeof val === 'string') {
                  setRootModel(val);
                }
              }}
            />
          </div>
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">首条任务指令（必填）</label>
            <antd.Input.TextArea
              disabled={submittingRoot}
              autoSize={{ minRows: 3, maxRows: 6 }}
              placeholder="输入将在该工作区执行的指令，创建后可在树上任意节点继续分叉…"
              value={rootText}
              onChange={(ev) => setRootText(ev.target.value)}
            />
          </div>
        </div>
      </antd.Modal>
    </div>
  );
}
