/**
 * 积木 AI 机器人专属右侧按需管理面板（BotConfigDrawer）：
 * 1. 默认隐藏，仅在用户点击顶部机器人头像/名称时按需滑出（~420px 宽，支持关闭）；
 * 2. 涵盖 3 个清晰分块：
 *    - 块 1：基础配置（Bot ID 复制、名称、默认模型、默认工作区、系统提示词与 prompts/ 目录文件）；
 *    - 块 2：自动与定时任务（BotSchedulerSection 增删改停/立即运行/跳工作区查看）；
 *    - 块 3：渠道与 Webhook 管理（BotChannelsSection 飞书状态、外置中继与 Webhook 列表）；
 * 3. 底部「保存配置」写回 config.yaml 并刷新全站 bots 列表；
 * 4. 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as channelsSection from './BotChannelsSection.tsx';
import * as schedulerSection from './BotSchedulerSection.tsx';

/** 机器人管理面板组件属性契约。 */
export interface BotConfigDrawerProps {
  /** 右侧管理面板是否展开可见。 */
  readonly open: boolean;
  /** 关闭面板回调函数。 */
  readonly onClose: () => void;
}

/**
 * 校验并标准化机器人基础配置快照字段。
 * @param bot 机器人配置对象。
 * @returns 可编辑草稿初始状态。
 */
function buildInitialDraft(bot: types.BotProfile): {
  readonly name: string;
  readonly model: string;
  readonly workspace: string;
  readonly systemPrompt: string;
  readonly relayWorker: string;
  readonly webhooks: readonly types.BotWebhookConfig[];
} {
  let systemPrompt = '';
  if (typeof bot.systemPrompt === 'string') {
    systemPrompt = bot.systemPrompt;
  }
  let relayWorker = '';
  if (typeof bot.relayWorker === 'string') {
    relayWorker = bot.relayWorker;
  }
  let webhooks: readonly types.BotWebhookConfig[] = [];
  const rawWebhooks: unknown = bot.webhooks;
  if (bot.webhooks !== undefined && Array.isArray(rawWebhooks)) {
    webhooks = bot.webhooks.map((item) => ({ ...item }));
  }
  let workspace = 'default';
  if (bot.workspace.trim().length > 0) {
    workspace = bot.workspace.trim();
  }
  return {
    name: bot.name,
    model: bot.model,
    workspace,
    systemPrompt,
    relayWorker,
    webhooks,
  };
}

/**
 * 组装默认工作区下拉选项（复用全站工作区列表并保留当前已有工作区兜底）。
 * @param input 工作区摘要数组与当前已配置的默认工作区 ID。
 * @returns AntD Select 选项列表。
 */
function buildWorkspaceOptions(input: {
  /** 全站工作区摘要列表。 */
  readonly workspaces: readonly { readonly id: string; readonly name: string }[];
  /** 当前草稿工作区 ID。 */
  readonly currentWorkspace: string;
}): Array<{
  /** 工作区唯一 ID。 */
  readonly value: string;
  /** 下拉展示文案。 */
  readonly label: string;
}> {
  const options: Array<{ readonly value: string; readonly label: string }> = [];
  const seen = new Set<string>();
  for (const ws of input.workspaces) {
    if (!seen.has(ws.id)) {
      seen.add(ws.id);
      options.push({ value: ws.id, label: `${ws.name} (${ws.id})` });
    }
  }
  const cleanCurrent = input.currentWorkspace.trim();
  if (cleanCurrent.length > 0 && !seen.has(cleanCurrent)) {
    seen.add(cleanCurrent);
    options.unshift({ value: cleanCurrent, label: `${cleanCurrent} (当前配置)` });
  }
  if (!seen.has('default')) {
    options.push({ value: 'default', label: '默认工作区 (default)' });
  }
  return options;
}

/**
 * 渲染机器人区右侧专属按需管理面板（基础配置 + 定时任务 + 渠道与 Webhook）。
 * 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 * @param props 抽屉开关态与关闭回调。
 * @returns 右侧管理抽屉 JSX 元素（关闭时返回 null）。
 */
export function BotConfigDrawer(props: BotConfigDrawerProps): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅机器人、模型、工作区列表并初始化表单草稿与飞书状态
  //==========================================================
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const models = botStoreMod.useBotStore((state) => state.models);
  const selectedBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const loadBots = botStoreMod.useBotStore((state) => state.loadBots);

  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);

  const selectedBot = react.useMemo(() => {
    return bots.find((item) => item.id === selectedBotId);
  }, [bots, selectedBotId]);

  const [nameDraft, setNameDraft] = react.useState<string>('');
  const [modelDraft, setModelDraft] = react.useState<string>('');
  const [workspaceDraft, setWorkspaceDraft] = react.useState<string>('default');
  const [promptDraft, setPromptDraft] = react.useState<string>('');
  const [relayDraft, setRelayDraft] = react.useState<string>('');
  const [webhooksDraft, setWebhooksDraft] = react.useState<readonly types.BotWebhookConfig[]>([]);
  const [saving, setSaving] = react.useState<boolean>(false);
  const [feishuApps, setFeishuApps] = react.useState<readonly types.FeishuAppStatus[]>([]);

  const syncDraftFromBot = react.useCallback((bot: types.BotProfile): void => {
    const initial = buildInitialDraft(bot);
    setNameDraft(initial.name);
    setModelDraft(initial.model);
    setWorkspaceDraft(initial.workspace);
    setPromptDraft(initial.systemPrompt);
    setRelayDraft(initial.relayWorker);
    setWebhooksDraft(initial.webhooks);
  }, []);

  react.useEffect(() => {
    if (!props.open || selectedBot === undefined) return;

    syncDraftFromBot(selectedBot);
  }, [props.open, selectedBot, syncDraftFromBot]);

  react.useEffect(() => {
    if (!props.open) return;

    if (workspaces.length === 0) {
      void loadWorkspaces({ silent: true });
    }
    void apiClient.fetchFeishuStatus({ silent: true }).then(
      (snap) => {
        setFeishuApps(snap.apps);
      },
      () => {
        setFeishuApps([]);
      },
    );
  }, [props.open, selectedBotId, workspaces.length, loadWorkspaces]);

  if (!props.open || selectedBot === undefined) return null;

  //==========================================================
  //  2. 计算下拉选项、未保存变更标记与保存写回动作
  //==========================================================
  const baseline = buildInitialDraft(selectedBot);
  const isDirty =
    nameDraft !== baseline.name
    || modelDraft !== baseline.model
    || workspaceDraft !== baseline.workspace
    || promptDraft !== baseline.systemPrompt
    || relayDraft !== baseline.relayWorker
    || JSON.stringify(webhooksDraft) !== JSON.stringify(baseline.webhooks);

  const modelOptions = botAttrUtils.buildModelSelectOptions({
    models,
    defaultModel: selectedBot.model,
    preferredModel: modelDraft,
  });
  const workspaceOptions = buildWorkspaceOptions({
    workspaces,
    currentWorkspace: workspaceDraft,
  });

  let promptDirText = 'prompts/';
  if (typeof selectedBot.promptDir === 'string' && selectedBot.promptDir.trim().length > 0) {
    promptDirText = selectedBot.promptDir.trim();
  }
  let promptFilesList: readonly string[] = [
    'prompts/01_dsh_base.md',
    'prompts/02_jimu_override.md',
  ];
  if (Array.isArray(selectedBot.promptFiles) && selectedBot.promptFiles.length > 0) {
    promptFilesList = selectedBot.promptFiles;
  }

  const handleSaveConfig = async (): Promise<void> => {
    const cleanName = nameDraft.trim();
    if (cleanName.length === 0) {
      void antdMsg.warning('机器人显示名称不能为空');
      return;
    }

    const sanitizedWebhooks: types.BotWebhookConfig[] = [];
    for (const item of webhooksDraft) {
      const cleanWhName = item.name.trim();
      const cleanWhUrl = item.url.trim();
      if (cleanWhName.length === 0) {
        void antdMsg.warning('请填写所有 Webhook 名称，或删除空行');
        return;
      }
      if (!cleanWhUrl.startsWith('http://') && !cleanWhUrl.startsWith('https://')) {
        void antdMsg.warning(`Webhook「${cleanWhName}」的 URL 必须以 http:// 或 https:// 开头`);
        return;
      }
      sanitizedWebhooks.push({
        id: item.id,
        name: cleanWhName,
        url: cleanWhUrl,
        enabled: item.enabled,
      });
    }

    let cleanWorkspace = workspaceDraft.trim();
    if (cleanWorkspace.length === 0) {
      cleanWorkspace = 'default';
    }

    setSaving(true);
    try {
      await apiClient.patchBotConfig({
        botId: selectedBot.id,
        name: cleanName,
        model: modelDraft.trim(),
        workspace: cleanWorkspace,
        systemPrompt: promptDraft,
        relayWorker: relayDraft.trim(),
        webhooks: sanitizedWebhooks,
      });
      await loadBots({ silent: true });
      void antdMsg.success('配置已保存生效');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存机器人配置失败' }));
    } finally {
      setSaving(false);
    }
  };

  //==========================================================
  //  3. 渲染右侧管理面板头部、三大分块与底部保存操作条
  //==========================================================
  const initialChar = selectedBot.name.trim().slice(0, 1);
  let avatarChar = '机';
  if (initialChar.length > 0) {
    avatarChar = initialChar;
  }

  return (
    <aside className="jb-bot-config-pane" aria-label="机器人专属配置与定时任务管理面板">
      <header className="jb-bot-config-pane__header">
        <div className="jb-bot-config-pane__title-wrap">
          <span className="jb-bot-config-pane__avatar" aria-hidden="true">
            {avatarChar}
          </span>
          <div className="jb-bot-config-pane__titles">
            <span className="jb-bot-config-pane__title">{selectedBot.name}</span>
            <span className="jb-bot-config-pane__sub">配置 · 定时任务 · 渠道管理</span>
          </div>
          {isDirty && (
            <antd.Tag color="warning" className="jb-tag-tight">
              未保存
            </antd.Tag>
          )}
        </div>
        <antd.Tooltip title="收起机器人管理面板">
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.CloseOutlined />}
            aria-label="关闭机器人管理面板"
            onClick={props.onClose}
          />
        </antd.Tooltip>
      </header>

      <div className="jb-bot-config-pane__body">
        <section className="jb-bot-cfg-section" aria-label="机器人基础配置">
          <div className="jb-bot-cfg-section__head">
            <span className="jb-bot-cfg-section__title">
              <antdIcons.SettingOutlined className="jb-icon-cyan" />
              <span>基础配置</span>
            </span>
            <span className="jb-bot-cfg-section__tip">写回 config.yaml</span>
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">Bot ID（只读）</label>
            <div className="jb-bot-cfg-id-row">
              <code className="jb-bot-cfg-id-code">{selectedBot.id}</code>
              <antd.Tooltip title="复制 Bot ID">
                <antd.Button
                  size="small"
                  type="text"
                  icon={<antdIcons.CopyOutlined />}
                  aria-label="复制 Bot ID"
                  onClick={() => {
                    void clipboardUtils.copyTextSafe({ text: selectedBot.id }).then((ok) => {
                      if (ok) {
                        void antdMsg.success('已复制 Bot ID');
                      }
                    });
                  }}
                />
              </antd.Tooltip>
            </div>
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">显示名称</label>
            <antd.Input
              size="small"
              value={nameDraft}
              placeholder="输入机器人展示名称…"
              onChange={(ev) => setNameDraft(ev.target.value)}
            />
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">默认模型</label>
            <antd.Select
              size="small"
              showSearch={{ optionFilterProp: 'label' }}
              className="jb-full-width"
              value={modelDraft}
              options={modelOptions}
              placeholder="选择默认模型…"
              onChange={(val) => {
                if (typeof val === 'string') {
                  setModelDraft(val);
                }
              }}
            />
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">默认工作区</label>
            <antd.Select
              size="small"
              showSearch={{ optionFilterProp: 'label' }}
              className="jb-full-width"
              value={workspaceDraft}
              options={workspaceOptions}
              placeholder="选择默认工作区…"
              onChange={(val) => {
                if (typeof val === 'string') {
                  setWorkspaceDraft(val);
                }
              }}
            />
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">系统提示词（systemPrompt）</label>
            <antd.Input.TextArea
              size="small"
              autoSize={{ minRows: 3, maxRows: 8 }}
              value={promptDraft}
              placeholder="填写该机器人的专属系统提示词指令…"
              onChange={(ev) => setPromptDraft(ev.target.value)}
            />
          </div>

          <div className="jb-bot-prompt-files">
            <div className="jb-bot-prompt-files__dir">
              <antdIcons.FolderOpenOutlined className="jb-icon-cyan" />
              <span>提示词目录：</span>
              <code>{promptDirText}</code>
            </div>
            <div className="jb-bot-prompt-files__list">
              {promptFilesList.map((filePath) => (
                <span key={filePath} className="jb-bot-prompt-file-chip">
                  <antdIcons.FileMarkdownOutlined />
                  <span>{filePath}</span>
                </span>
              ))}
            </div>
          </div>
        </section>

        <schedulerSection.BotSchedulerSection
          botId={selectedBot.id}
          defaultWorkspace={workspaceDraft}
          workspaces={workspaces}
        />

        <channelsSection.BotChannelsSection
          botId={selectedBot.id}
          feishuBinding={selectedBot.feishu}
          feishuApps={feishuApps}
          relayWorker={relayDraft}
          webhooks={webhooksDraft}
          onChangeRelayWorker={setRelayDraft}
          onChangeWebhooks={setWebhooksDraft}
        />
      </div>

      <footer className="jb-bot-config-pane__footer">
        <antd.Button
          size="small"
          disabled={!isDirty || saving}
          onClick={() => syncDraftFromBot(selectedBot)}
        >
          还原改动
        </antd.Button>
        <antd.Button
          size="small"
          type="primary"
          icon={<antdIcons.SaveOutlined />}
          loading={saving}
          onClick={() => void handleSaveConfig()}
        >
          保存配置
        </antd.Button>
      </footer>
    </aside>
  );
}
