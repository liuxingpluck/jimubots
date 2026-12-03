/**
 * 积木 AI 工作区节点分叉表单组件（WorkspaceForkBox）：
 * 在工作区树形地图详情栏底部提供「前台 / 后台」与「执行 Bot」选择并从当前节点长出新分支。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as wsHelper from '../../stores/WorkspaceStoreHelper.ts';

/** 节点分叉表单属性。 */
export interface WorkspaceForkBoxProps {
  readonly workspaceId: string;       /** 当前所属工作区 ID */
  readonly defaultBotId: string;      /** 工作区默认机器人 ID */
  readonly sourceSessionId: string;   /** 被分叉的来源会话编号 */
  readonly defaultBotGuess: string;   /** 来自节点优先推断的机器人 ID */
  readonly focusTick: number;         /** 外部聚焦脉冲计数 */
}

/**
 * 渲染工作区节点「从此节点分叉」嵌入式表单。
 * @param props 分叉表单属性。
 * @returns 分叉表单 JSX 元素。
 */
export function WorkspaceForkBox(props: WorkspaceForkBoxProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [forkDraft, setForkDraft] = react.useState<string>('');
  const [forkKind, setForkKind] = react.useState<'front' | 'work'>('work');
  const [forkBotId, setForkBotId] = react.useState<string>('');
  const [submitting, setSubmitting] = react.useState<boolean>(false);
  const forkInputRef = react.useRef<HTMLTextAreaElement | null>(null);

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const startOrForkSession = workspaceStoreMod.useWorkspaceStore((state) => state.startOrForkSession);

  react.useEffect(() => {
    let preferred = props.defaultBotGuess.trim();
    if (preferred.length === 0) {
      preferred = props.defaultBotId.trim();
    }
    if (preferred.length === 0 && bots[0] !== undefined) {
      preferred = bots[0].id;
    }
    setForkBotId(preferred);
  }, [props.sourceSessionId, props.defaultBotGuess, props.defaultBotId, bots]);

  react.useEffect(() => {
    if (props.focusTick > 0 && forkInputRef.current !== null) {
      forkInputRef.current.focus();
    }
  }, [props.focusTick]);

  const botOptions = react.useMemo(() => {
    return bots.map((item) => ({ value: item.id, label: `${item.name} (${item.id})` }));
  }, [bots]);

  const handleSubmitFork = async (): Promise<void> => {
    const cleanText = forkDraft.trim();
    if (cleanText.length === 0 || submitting || props.workspaceId.length === 0) return;

    setSubmitting(true);
    try {
      const started = await startOrForkSession({
        workspaceId: props.workspaceId,
        text: cleanText,
        kind: forkKind,
        botId: forkBotId,
        forkFromSessionId: props.sourceSessionId,
      });
      setForkDraft('');
      const suffix = props.sourceSessionId.slice(-4);
      const nextSuffix = started.sessionId.slice(-4);
      void antdMsg.success(`已从节点 #${suffix} 分叉 ${forkKind} 会话 #${nextSuffix}`);
    } catch (err: unknown) {
      void antdMsg.error(`分叉失败：${wsHelper.readWorkspaceErrorText({ err })}`);
    } finally {
      setSubmitting(false);
    }
  };

  let selectedBotVal: string | undefined;
  if (forkBotId.length > 0) {
    selectedBotVal = forkBotId;
  }

  return (
    <div className="jb-smap-inspector__fork-box">
      <div className="jb-smap-inspector__fork-head">
        <antdIcons.ForkOutlined style={{ color: 'var(--jb-cyan)' }} />
        <span>从此节点分叉</span>
      </div>
      <div className="jb-ws-fork-controls">
        <antd.Segmented
          size="small"
          value={forkKind}
          options={[
            { label: '后台 work', value: 'work' },
            { label: '前台 front', value: 'front' },
          ]}
          onChange={(val) => {
            if (val === 'front' || val === 'work') {
              setForkKind(val);
            }
          }}
        />
        <antd.Select
          size="small"
          className="jb-ws-fork-controls__bot"
          placeholder="选择执行 Bot"
          value={selectedBotVal}
          options={botOptions}
          onChange={(val) => {
            if (typeof val === 'string') {
              setForkBotId(val);
            }
          }}
        />
      </div>
      <antd.Input.TextArea
        ref={(inst) => {
          let textEl: HTMLTextAreaElement | null = null;
          if (inst !== null && inst.resizableTextArea !== undefined) {
            textEl = inst.resizableTextArea.textArea;
          }
          forkInputRef.current = textEl;
        }}
        value={forkDraft}
        autoSize={{ minRows: 2, maxRows: 4 }}
        placeholder="输入分叉指令，立即在此工作区节点上长出新分支…"
        onChange={(ev) => setForkDraft(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
            ev.preventDefault();
            void handleSubmitFork();
          }
        }}
      />
      <div className="jb-smap-inspector__fork-foot">
        <antd.Button
          type="primary"
          size="small"
          icon={<antdIcons.ForkOutlined />}
          loading={submitting}
          disabled={forkDraft.trim().length === 0 || props.workspaceId.length === 0}
          onClick={() => void handleSubmitFork()}
        >
          立即分叉
        </antd.Button>
      </div>
    </div>
  );
}
