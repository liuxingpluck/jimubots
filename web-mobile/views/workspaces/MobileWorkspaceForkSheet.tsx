/**
 * 积木 AI 独立手机端工作区节点「从此节点分叉」底部抽屉组件：
 * 1. 支持在工作区一级目录快捷菜单与二级会话页顶栏呼出，选择执行 Bot 并输入新分支首条指令；
 * 2. 提交后调用 startOrForkSession 自动创建独立子会话并直接钻取进入新分支对话页；
 * 3. 挂载方：web-mobile/views/workspaces/MobileWorkspaceTreeView.tsx、MobileWorkspaceSessionView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as mobileBottomSheet from '../../shared/MobileBottomSheet.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';

/** 节点分叉底部抽屉属性契约。 */
export interface MobileWorkspaceForkSheetProps {
  /** 抽屉当前是否打开。 */
  readonly open: boolean;
  /** 所属工作区 ID。 */
  readonly workspaceId: string;
  /** 工作区默认机器人 ID。 */
  readonly defaultBotId: string;
  /** 被分叉的来源 20 位会话编号。 */
  readonly sourceSessionId: string;
  /** 来源会话展示标题。 */
  readonly sourceTitle: string;
  /** 推断默认机器人 ID。 */
  readonly defaultBotGuess: string;
  /** 关闭抽屉回调。 */
  readonly onClose: () => void;
}

/**
 * 渲染手机端「从此节点分叉」底部滑出抽屉。
 * 挂载方：MobileWorkspaceTreeView.tsx、MobileWorkspaceSessionView.tsx。
 * @param props 分叉目标会话、工作区上下文与关闭回调。
 * @returns 底部抽屉 JSX 元素。
 */
export function MobileWorkspaceForkSheet(props: MobileWorkspaceForkSheetProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const [forkDraft, setForkDraft] = react.useState<string>('');
  const [forkBotId, setForkBotId] = react.useState<string>('');
  const [submitting, setSubmitting] = react.useState<boolean>(false);

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const startOrForkSession = workspaceStoreMod.useWorkspaceStore((state) => state.startOrForkSession);

  react.useEffect(() => {
    if (!props.open) return;

    let preferred = props.defaultBotGuess.trim();
    if (preferred.length === 0) {
      preferred = props.defaultBotId.trim();
    }
    if (preferred.length === 0 && bots[0] !== undefined) {
      preferred = bots[0].id;
    }
    setForkBotId(preferred);
    setForkDraft('');
  }, [props.open, props.sourceSessionId, props.defaultBotGuess, props.defaultBotId, bots]);

  const botOptions = react.useMemo(() => {
    return botAttrUtils.buildBotSelectOptions({ bots });
  }, [bots]);

  const handleSubmit = async (): Promise<void> => {
    const cleanText = forkDraft.trim();
    if (cleanText.length === 0 || props.workspaceId.length === 0 || submitting) return;

    setSubmitting(true);
    try {
      const started = await startOrForkSession({
        workspaceId: props.workspaceId,
        text: cleanText,
        kind: 'front',
        botId: forkBotId,
        forkFromSessionId: props.sourceSessionId,
      });
      void antdMsg.success(`已分叉新分支 #${started.sessionId.slice(-4)}`);
      props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(`分叉失败：${errorUtils.extractErrorMessage({ err })}`);
    } finally {
      setSubmitting(false);
    }
  };

  let botSelectVal: string | undefined;
  if (forkBotId.length > 0) {
    botSelectVal = forkBotId;
  }

  return (
    <mobileBottomSheet.MobileBottomSheet
      open={props.open}
      title="从此节点分叉新分支"
      subtitle={props.sourceTitle}
      onClose={props.onClose}
    >
      <div className="jb-m-fork-sheet">
        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">执行机器人</label>
          <antd.Select
            className="jb-full-width"
            placeholder="选择执行 Bot"
            value={botSelectVal}
            options={botOptions}
            onChange={(val) => {
              if (typeof val === 'string') {
                setForkBotId(val);
              }
            }}
          />
        </div>

        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">新分支首条任务指令</label>
          <antd.Input.TextArea
            autoSize={{ minRows: 3, maxRows: 6 }}
            placeholder="基于当前节点上下文开启独立分支对话…"
            value={forkDraft}
            onChange={(ev) => setForkDraft(ev.target.value)}
          />
        </div>

        <div className="jb-m-fork-sheet__actions">
          <antd.Button size="large" onClick={props.onClose}>
            取消
          </antd.Button>
          <antd.Button
            size="large"
            type="primary"
            icon={<antdIcons.ForkOutlined />}
            loading={submitting}
            disabled={forkDraft.trim().length === 0}
            onClick={() => void handleSubmit()}
          >
            立即分叉并进入
          </antd.Button>
        </div>
      </div>
    </mobileBottomSheet.MobileBottomSheet>
  );
}
