/**
 * 积木 AI 独立手机端「新建工作区」弹窗组件：
 * 1. 允许填写工作区短 ID（字母/数字/下划线/短横线）、显示名称、描述与默认关联机器人；
 * 2. 创建成功后自动切换进入新建工作区目录；
 * 3. 挂载方：web-mobile/views/workspaces/MobileWorkspacesView.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';

/** 新建工作区弹窗属性契约。 */
export interface MobileWorkspaceCreateModalProps {
  /** 弹窗当前是否开启。 */
  readonly open: boolean;
  /** 关闭弹窗回调。 */
  readonly onClose: () => void;
}

/** 工作区安全短 ID 格式校验正则。 */
const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/u;

/**
 * 渲染手机端「新建工作区」弹窗。
 * 挂载方：web-mobile/views/workspaces/MobileWorkspacesView.tsx。
 * @param props 弹窗开关与关闭回调。
 * @returns 新建工作区 Modal JSX 元素。
 */
export function MobileWorkspaceCreateModal(props: MobileWorkspaceCreateModalProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const createWorkspace = workspaceStoreMod.useWorkspaceStore((state) => state.createWorkspace);

  const [wsId, setWsId] = react.useState<string>('');
  const [wsName, setWsName] = react.useState<string>('');
  const [wsDesc, setWsDesc] = react.useState<string>('');
  const [defaultBotId, setDefaultBotId] = react.useState<string>('');
  const [submitting, setSubmitting] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (!props.open) return;

    setWsId('');
    setWsName('');
    setWsDesc('');
    let firstBot = '';
    if (bots[0] !== undefined) {
      firstBot = bots[0].id;
    }
    setDefaultBotId(firstBot);
  }, [props.open, bots]);

  const botOptions = react.useMemo(() => {
    return botAttrUtils.buildBotSelectOptions({ bots });
  }, [bots]);

  const handleSubmit = async (): Promise<void> => {
    const cleanId = wsId.trim();
    if (!WORKSPACE_ID_RE.test(cleanId)) {
      void antdMsg.warning('工作区 ID 仅支持 1~48 位字母、数字、下划线或短横线');
      return;
    }
    setSubmitting(true);
    try {
      const created = await createWorkspace({
        id: cleanId,
        name: wsName.trim(),
        description: wsDesc.trim(),
        defaultBotId: defaultBotId.trim(),
      });
      void antdMsg.success(`已创建并切换至工作区「${created.name}」`);
      props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(`创建失败：${errorUtils.extractErrorMessage({ err })}`);
    } finally {
      setSubmitting(false);
    }
  };

  let botSelectVal: string | undefined;
  if (defaultBotId.length > 0) {
    botSelectVal = defaultBotId;
  }

  return (
    <antd.Modal
      title="新建工作区"
      open={props.open}
      onCancel={props.onClose}
      confirmLoading={submitting}
      okText="创建并切换"
      cancelText="取消"
      width="92vw"
      onOk={() => void handleSubmit()}
    >
      <div className="jb-m-modal-form">
        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">工作区标识 ID（必填，字母/数字/-/_）</label>
          <antd.Input
            placeholder="例如：mobile-app-dev"
            value={wsId}
            onChange={(ev) => setWsId(ev.target.value)}
          />
        </div>
        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">显示名称（可选）</label>
          <antd.Input
            placeholder="例如：移动端研发工作区"
            value={wsName}
            onChange={(ev) => setWsName(ev.target.value)}
          />
        </div>
        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">默认执行机器人</label>
          <antd.Select
            className="jb-full-width"
            placeholder="选择默认 Bot"
            value={botSelectVal}
            options={botOptions}
            onChange={(val) => {
              if (typeof val === 'string') {
                setDefaultBotId(val);
              }
            }}
          />
        </div>
        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">用途描述（可选）</label>
          <antd.Input.TextArea
            autoSize={{ minRows: 2, maxRows: 4 }}
            placeholder="简要说明该隔离工作区的业务范围…"
            value={wsDesc}
            onChange={(ev) => setWsDesc(ev.target.value)}
          />
        </div>
      </div>
    </antd.Modal>
  );
}
