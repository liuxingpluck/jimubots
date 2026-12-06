/**
 * 积木 AI 机器人渠道、外置中继与 Webhook 配置管理区块组件（BotChannelsSection）：
 * 1. 展示该机器人绑定的飞书应用状态（启用标记、脱敏 App ID 与实时长连接状态）；
 * 2. 支持编辑外置中继 Worker 名称（relayWorker）与出站 Webhook 列表（新增/启停/删除）；
 * 3. 与基础配置共享底部「保存配置」写回 config.yaml；
 * 4. 挂载方：web/plugins/bots-chat/BotConfigDrawer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../types/Types.ts';

/** 渠道与 Webhook 管理区块组件属性契约。 */
export interface BotChannelsSectionProps {
  /** 当前管理的机器人唯一 ID。 */
  readonly botId: string;
  /** 来自 /api/bots 的飞书绑定脱敏摘要（可选）。 */
  readonly feishuBinding?: types.BotFeishuBinding;
  /** 来自 /api/feishu/status 的在线飞书应用列表。 */
  readonly feishuApps: readonly types.FeishuAppStatus[];
  /** 当前编辑中的外置中继 Worker 名称草稿。 */
  readonly relayWorker: string;
  /** 当前编辑中的 Webhook 列表草稿。 */
  readonly webhooks: readonly types.BotWebhookConfig[];
  /** 更新外置中继 Worker 名称回调。 */
  readonly onChangeRelayWorker: (nextVal: string) => void;
  /** 更新 Webhook 列表回调。 */
  readonly onChangeWebhooks: (nextList: readonly types.BotWebhookConfig[]) => void;
}

/**
 * 生成前端临时唯一 Webhook ID（仅在新增条目时使用）。
 * @returns 简洁无碰撞标识串。
 */
function createWebhookId(): string {
  const tsPart = String(Date.now());
  const randPart = Math.random().toString(36).slice(2, 7);
  return `wh-${tsPart}-${randPart}`;
}

/**
 * 渲染飞书应用只读连接状态、外置中继 Worker 输入与 Webhook 列表编辑区。
 * 挂载方：web/plugins/bots-chat/BotConfigDrawer.tsx。
 * @param props 飞书绑定/实时状态与中继/Webhook 草稿及更新回调。
 * @returns 渠道与 Webhook 管理区块 JSX 元素。
 */
export function BotChannelsSection(props: BotChannelsSectionProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护新增 Webhook 表单输入草稿并匹配飞书实时状态
  //==========================================================
  const [newWhName, setNewWhName] = react.useState<string>('');
  const [newWhUrl, setNewWhUrl] = react.useState<string>('');
  const [addFormOpen, setAddFormOpen] = react.useState<boolean>(false);

  react.useEffect(() => {
    setAddFormOpen(false);
    setNewWhName('');
    setNewWhUrl('');
  }, [props.botId]);

  const matchedApps = props.feishuApps.filter((app) => app.botId === props.botId);
  const hasRichFeishu =
    props.feishuBinding !== undefined
    && (props.feishuBinding.appIdMasked.length > 0 || props.feishuBinding.enabled);
  const hasBindingInfo = hasRichFeishu || matchedApps.length > 0;
  let feishuEnabled = false;
  let feishuAppId = '';
  if (props.feishuBinding !== undefined) {
    feishuEnabled = props.feishuBinding.enabled;
    feishuAppId = props.feishuBinding.appIdMasked;
  }
  const firstApp = matchedApps[0];
  if (firstApp !== undefined) {
    feishuEnabled = firstApp.enabled;
    if (feishuAppId.length === 0) {
      feishuAppId = firstApp.appIdPrefix;
    }
  }

  //==========================================================
  //  2. 处理 Webhook 列表增删与启停切换操作
  //==========================================================
  const handleAddWebhook = (): void => {
    const cleanName = newWhName.trim();
    const cleanUrl = newWhUrl.trim();
    if (cleanName.length === 0) {
      void antdMsg.warning('请填写 Webhook 名称');
      return;
    }
    if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
      void antdMsg.warning('Webhook URL 必须以 http:// 或 https:// 开头');
      return;
    }

    const nextItem: types.BotWebhookConfig = {
      id: createWebhookId(),
      name: cleanName,
      url: cleanUrl,
      enabled: true,
    };
    props.onChangeWebhooks([...props.webhooks, nextItem]);
    setNewWhName('');
    setNewWhUrl('');
    setAddFormOpen(false);
  };

  const handleToggleWebhook = (whId: string, enabled: boolean): void => {
    const nextList = props.webhooks.map((item) => {
      if (item.id !== whId) return item;

      return { ...item, enabled };
    });
    props.onChangeWebhooks(nextList);
  };

  const handleUpdateWebhookField = (input: {
    readonly id: string;
    readonly name?: string;
    readonly url?: string;
  }): void => {
    const nextList = props.webhooks.map((item) => {
      if (item.id !== input.id) return item;

      let nextName = item.name;
      if (input.name !== undefined) {
        nextName = input.name;
      }
      let nextUrl = item.url;
      if (input.url !== undefined) {
        nextUrl = input.url;
      }
      return { ...item, name: nextName, url: nextUrl };
    });
    props.onChangeWebhooks(nextList);
  };

  const handleDeleteWebhook = (whId: string): void => {
    props.onChangeWebhooks(props.webhooks.filter((item) => item.id !== whId));
  };

  //==========================================================
  //  3. 渲染飞书状态卡、外置中继输入框与 Webhook 编辑列表
  //==========================================================
  let feishuStatusColor = 'default';
  let feishuStatusText = '已停用';
  if (feishuEnabled) {
    feishuStatusColor = 'processing';
    feishuStatusText = '已启用';
  }
  if (firstApp !== undefined && firstApp.connected) {
    feishuStatusColor = 'success';
    feishuStatusText = '长连接在线';
  }

  return (
    <section className="jb-bot-cfg-section" aria-label="渠道与 Webhook 管理">
      <div className="jb-bot-cfg-section__head">
        <span className="jb-bot-cfg-section__title">
          <antdIcons.ApiOutlined className="jb-icon-cyan" />
          <span>渠道与 Webhook</span>
        </span>
        <span className="jb-bot-cfg-section__tip">随底部保存写回</span>
      </div>

      <div className="jb-bot-feishu-card">
        <div className="jb-bot-feishu-card__row">
          <span className="jb-bot-feishu-card__label">飞书应用渠道</span>
          {!hasBindingInfo && <antd.Tag className="jb-tag-tight">未绑定</antd.Tag>}
          {hasBindingInfo && (
            <antd.Tag color={feishuStatusColor} className="jb-tag-tight">
              {feishuStatusText}
            </antd.Tag>
          )}
        </div>
        {!hasBindingInfo && (
          <div className="jb-bot-feishu-card__hint">
            当前机器人尚未在 config.yaml 的 channels.feishu 中绑定飞书应用。
          </div>
        )}
        {hasBindingInfo && (
          <div className="jb-bot-feishu-card__meta">
            {feishuAppId.length > 0 && <span className="jb-mono-chip">AppID: {feishuAppId}</span>}
            {firstApp !== undefined && (
              <span className="jb-mono-chip">已处理: {String(firstApp.processedCount)}</span>
            )}
          </div>
        )}
      </div>

      <div className="jb-bot-cfg-field">
        <label className="jb-bot-cfg-label">外置中继 Worker（relayWorker）</label>
        <antd.Input
          size="small"
          allowClear
          placeholder="可选，如 XiaoHe（留空不启用外置中继）"
          value={props.relayWorker}
          onChange={(ev) => props.onChangeRelayWorker(ev.target.value)}
        />
      </div>

      <div className="jb-bot-wh-head">
        <span className="jb-bot-cfg-label">出站 Webhook ({String(props.webhooks.length)})</span>
        <antd.Button
          size="small"
          type="dashed"
          icon={<antdIcons.PlusOutlined />}
          onClick={() => setAddFormOpen((prev) => !prev)}
        >
          添加 Webhook
        </antd.Button>
      </div>

      {addFormOpen && (
        <div className="jb-bot-sched-form">
          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">Webhook 名称</label>
            <antd.Input
              size="small"
              placeholder="例如：飞书告警群机器人"
              value={newWhName}
              onChange={(ev) => setNewWhName(ev.target.value)}
            />
          </div>
          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">回调地址（URL）</label>
            <antd.Input
              size="small"
              placeholder="https://example.com/webhook"
              value={newWhUrl}
              onChange={(ev) => setNewWhUrl(ev.target.value)}
            />
          </div>
          <div className="jb-bot-sched-form__foot">
            <antd.Button size="small" onClick={() => setAddFormOpen(false)}>
              取消
            </antd.Button>
            <antd.Button size="small" type="primary" onClick={handleAddWebhook}>
              加入列表
            </antd.Button>
          </div>
        </div>
      )}

      {props.webhooks.length === 0 && !addFormOpen && (
        <div className="jb-bot-cfg-empty">暂无 Webhook 配置，可点击右上角添加。</div>
      )}

      <div className="jb-bot-wh-list">
        {props.webhooks.map((wh) => (
          <div key={wh.id} className="jb-bot-wh-item" data-disabled={!wh.enabled}>
            <div className="jb-bot-wh-item__top">
              <antd.Input
                size="small"
                placeholder="Webhook 名称"
                value={wh.name}
                onChange={(ev) => handleUpdateWebhookField({ id: wh.id, name: ev.target.value })}
              />
              <antd.Switch
                size="small"
                checked={wh.enabled}
                aria-label={`切换 Webhook ${wh.name} 启停`}
                onChange={(checked) => handleToggleWebhook(wh.id, checked)}
              />
              <antd.Button
                size="small"
                danger
                type="text"
                icon={<antdIcons.DeleteOutlined />}
                aria-label={`删除 Webhook ${wh.name}`}
                onClick={() => handleDeleteWebhook(wh.id)}
              />
            </div>
            <antd.Input
              size="small"
              placeholder="https://..."
              value={wh.url}
              onChange={(ev) => handleUpdateWebhookField({ id: wh.id, url: ev.target.value })}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
