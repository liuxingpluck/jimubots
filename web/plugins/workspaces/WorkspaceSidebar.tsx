/**
 * 积木 AI 左侧工作区列表侧边栏组件：
 * 展示工作区名称、安全 ID、关联会话数/运行中徽章，并提供「+ 新建工作区」弹窗。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as wsHelper from '../../stores/WorkspaceStoreHelper.ts';

/** 工作区 ID 安全校验正则（与后端保持一致）。 */
const SAFE_WS_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;

/** Windows 系统保留设备名拦截正则。 */
const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

/** 左侧工作区栏组件属性。 */
export interface WorkspaceSidebarProps {
  readonly onAfterSelect?: () => void;    /** 选中工作区后可选回调（如移动端关闭抽屉） */
}

/**
 * 渲染左侧工作区选择列表与新建工作区弹窗。
 * @param props 侧栏属性。
 * @returns 工作区侧栏 JSX 元素。
 */
export function WorkspaceSidebar(props: WorkspaceSidebarProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  const [draftId, setDraftId] = react.useState<string>('');
  const [draftName, setDraftName] = react.useState<string>('');
  const [draftDesc, setDraftDesc] = react.useState<string>('');
  const [draftBotId, setDraftBotId] = react.useState<string>('');
  const [creating, setCreating] = react.useState<boolean>(false);
  const [createErr, setCreateErr] = react.useState<string>('');
  const createLockRef = react.useRef<boolean>(false);

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const loadingWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadingWorkspaces);
  const selectWorkspace = workspaceStoreMod.useWorkspaceStore((state) => state.selectWorkspace);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);
  const createWorkspace = workspaceStoreMod.useWorkspaceStore((state) => state.createWorkspace);

  const botOptions = react.useMemo(() => {
    const out: Array<{ readonly value: string; readonly label: string }> = [
      { value: '', label: '跟随系统默认 Bot' },
    ];
    for (const bot of bots) {
      out.push({ value: bot.id, label: `${bot.name} (${bot.id})` });
    }
    return out;
  }, [bots]);

  const handleOpenCreate = (): void => {
    setDraftId('');
    setDraftName('');
    setDraftDesc('');
    setDraftBotId('');
    setCreateErr('');
    setCreateOpen(true);
  };

  const handleCreateSubmit = async (): Promise<void> => {
    const cleanId = draftId.trim();
    if (!SAFE_WS_ID_RE.test(cleanId) || RESERVED_DEVICE_RE.test(cleanId)) {
      setCreateErr('工作区 ID 仅允许 1~48 位字母、数字、下划线或短横线，且禁止系统保留设备名');
      return;
    }
    if (createLockRef.current || creating) return;

    createLockRef.current = true;
    setCreating(true);
    setCreateErr('');
    try {
      const created = await createWorkspace({
        id: cleanId,
        name: draftName.trim(),
        description: draftDesc.trim(),
        defaultBotId: draftBotId.trim(),
      });
      setCreateOpen(false);
      void antdMsg.success(`已创建工作区「${created.name}」`);
      if (props.onAfterSelect !== undefined) {
        props.onAfterSelect();
      }
    } catch (err: unknown) {
      setCreateErr(wsHelper.readWorkspaceErrorText({ err }));
    } finally {
      createLockRef.current = false;
      setCreating(false);
    }
  };

  return (
    <section className="jb-sidebar__bots" aria-label="工作区选择器">
      <div className="jb-section-head">
        <span className="jb-section-head__title">
          <antdIcons.FolderOpenOutlined />
          <span>工作区 ({String(workspaces.length)})</span>
        </span>
        <span className="jb-section-head__actions">
          <antd.Tooltip title="新建工作区">
            <antd.Button
              type="primary"
              size="small"
              icon={<antdIcons.PlusOutlined />}
              onClick={handleOpenCreate}
            >
              新建工作区
            </antd.Button>
          </antd.Tooltip>
          <antd.Tooltip title="刷新工作区列表">
            <antd.Button
              type="text"
              size="small"
              loading={loadingWorkspaces}
              icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新工作区列表"
              onClick={() => void loadWorkspaces({ silent: false })}
            />
          </antd.Tooltip>
        </span>
      </div>

      <div className="jb-scroll-list" role="listbox" aria-label="工作区列表">
        {workspaces.length === 0 && (
          <div className="jb-empty-hint">
            {loadingWorkspaces && '正在加载工作区列表…'}
            {!loadingWorkspaces && '暂无工作区，点击上方「新建工作区」创建'}
          </div>
        )}

        {workspaces.map((ws) => {
          const isActive = ws.id === selectedWorkspaceId;
          const initialChar = ws.name.trim().slice(0, 1);
          let avatarChar = '工';
          if (initialChar.length > 0) {
            avatarChar = initialChar;
          }

          return (
            <button
              key={ws.id}
              type="button"
              role="option"
              aria-selected={isActive}
              className="jb-bot-item jb-ws-item"
              data-active={isActive}
              onClick={() => {
                selectWorkspace({ workspaceId: ws.id });
                if (props.onAfterSelect !== undefined) {
                  props.onAfterSelect();
                }
              }}
            >
              <div className="jb-bot-item__top">
                <span className="jb-bot-item__name">
                  <span className="jb-bot-item__avatar jb-ws-item__avatar" aria-hidden="true">
                    {avatarChar}
                  </span>
                  <span className="jb-bot-item__label" title={ws.name}>
                    {ws.name}
                  </span>
                </span>
                <span className="jb-ws-item__badges">
                  {ws.runningCount > 0 && (
                    <span className="jb-ws-badge jb-ws-badge--run">
                      <span className="jb-smap-badge__pulse" aria-hidden="true" />
                      <span>{String(ws.runningCount)}</span>
                    </span>
                  )}
                  <span className="jb-ws-badge" title={`关联会话数：${String(ws.sessionCount)}`}>
                    {String(ws.sessionCount)} 会话
                  </span>
                </span>
              </div>

              <div className="jb-ws-item__sub">
                <span className="jb-bot-item__model" title={`ID：${ws.id}`}>
                  {ws.id}
                </span>
                {ws.defaultBotId.length > 0 && (
                  <span className="jb-bot-item__ws" title={`默认 Bot：${ws.defaultBotId}`}>
                    {ws.defaultBotId}
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      <antd.Modal
        title="新建工作区"
        open={createOpen}
        closable={!creating}
        maskClosable={!creating}
        cancelButtonProps={{ disabled: creating }}
        onCancel={() => {
          if (!creating) {
            setCreateOpen(false);
          }
        }}
        onOk={() => void handleCreateSubmit()}
        confirmLoading={creating}
        okText="创建工作区"
        cancelText="取消"
      >
        <div className="jb-ws-modal-form">
          {createErr.length > 0 && <antd.Alert type="error" showIcon message={createErr} />}
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">工作区标识 ID（必填）</label>
            <antd.Input
              disabled={creating}
              placeholder="例如 proj-alpha（仅字母、数字、_、-）"
              value={draftId}
              onChange={(ev) => setDraftId(ev.target.value)}
            />
          </div>
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">显示名称</label>
            <antd.Input
              disabled={creating}
              placeholder="例如：研发主项目（留空默认同 ID）"
              value={draftName}
              onChange={(ev) => setDraftName(ev.target.value)}
            />
          </div>
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">默认执行机器人</label>
            <antd.Select
              disabled={creating}
              value={draftBotId}
              options={botOptions}
              onChange={(val) => {
                if (typeof val === 'string') {
                  setDraftBotId(val);
                }
              }}
            />
          </div>
          <div className="jb-ws-modal-field">
            <label className="jb-ws-modal-label">说明描述（可选）</label>
            <antd.Input.TextArea
              disabled={creating}
              autoSize={{ minRows: 2, maxRows: 3 }}
              placeholder="简要说明该工作区用途…"
              value={draftDesc}
              onChange={(ev) => setDraftDesc(ev.target.value)}
            />
          </div>
        </div>
      </antd.Modal>
    </section>
  );
}
