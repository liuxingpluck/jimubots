/**
 * 积木 AI 系统设置抽屉组件：
 * 展示服务运行状态、后端与前端在线插件清单、SQLite 数据库与三轨日志路径、脱敏供应商/机器人快照及主题切换。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as webBusMod from '../../core/WebBus.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';

/**
 * 安全提取普通对象字段集合，过滤数组与原始类型。
 * @param input 未知值包装对象。
 * @returns 规范化字典对象。
 */
function toPlainDict(input: { readonly value: unknown }): Record<string, unknown> {
  if (typeof input.value === 'object' && input.value !== null && !Array.isArray(input.value)) {
    return input.value as Record<string, unknown>;
  }
  return {};
}

/**
 * 读取供应商脱敏配置列表供设置界面直观展示。
 * @param input 脱敏配置字典。
 * @returns 供应商摘要列表。
 */
function extractProviders(input: { readonly settings: Record<string, unknown> | undefined }): ReadonlyArray<{
  readonly id: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey: string;
}> {
  if (input.settings === undefined) return [];

  const providersObj = toPlainDict({ value: input.settings.providers });
  const list: Array<{
    readonly id: string;
    readonly api: string;
    readonly baseUrl: string;
    readonly apiKey: string;
  }> = [];
  for (const [id, rawCfg] of Object.entries(providersObj)) {
    const cfg = toPlainDict({ value: rawCfg });
    let apiText = 'openai-completions';
    if (typeof cfg.api === 'string' && cfg.api.length > 0) {
      apiText = cfg.api;
    }
    let baseUrlText = '';
    if (typeof cfg.base_url === 'string') {
      baseUrlText = cfg.base_url;
    }
    let apiKeyText = '(未配置)';
    if (typeof cfg.api_key === 'string' && cfg.api_key.length > 0) {
      apiKeyText = cfg.api_key;
    }
    list.push({ id, api: apiText, baseUrl: baseUrlText, apiKey: apiKeyText });
  }
  return list;
}

/**
 * 渲染系统状态与设置侧滑抽屉。
 * @returns AntD Drawer JSX 元素。
 */
export function SettingsDrawer(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [tokenInput, setTokenInput] = react.useState<string>(() => apiClient.getSavedAuthToken());

  const open = uiStoreMod.useUiStore((state) => state.settingsOpen);
  const theme = uiStoreMod.useUiStore((state) => state.theme);
  const settingsSnapshot = uiStoreMod.useUiStore((state) => state.settingsSnapshot);
  const loadingSettings = uiStoreMod.useUiStore((state) => state.loadingSettings);
  const reloadingSettings = uiStoreMod.useUiStore((state) => state.reloadingSettings);
  const setSettingsOpen = uiStoreMod.useUiStore((state) => state.setSettingsOpen);
  const setTheme = uiStoreMod.useUiStore((state) => state.setTheme);
  const loadSettingsSnapshot = uiStoreMod.useUiStore((state) => state.loadSettingsSnapshot);
  const reloadServerConfig = uiStoreMod.useUiStore((state) => state.reloadServerConfig);

  const health = botStoreMod.useBotStore((state) => state.health);
  const online = botStoreMod.useBotStore((state) => state.online);
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const loadHealth = botStoreMod.useBotStore((state) => state.loadHealth);
  const loadBots = botStoreMod.useBotStore((state) => state.loadBots);

  react.useEffect(() => {
    if (open) {
      setTokenInput(apiClient.getSavedAuthToken());
      void loadSettingsSnapshot();
    }
  }, [open, loadSettingsSnapshot]);

  const providers = extractProviders({ settings: settingsSnapshot });
  const webPlugins = webBusMod.webBus.listManifests();

  let statusTagColor = 'error';
  let statusText = '离线';
  if (online) {
    statusTagColor = 'success';
    statusText = '运行中';
  }

  let portText = '30086';
  let versionText = '-';
  let dataDirText = '-';
  let dbPathText = '-';
  let busLogText = '-';
  let webLogText = '-';
  let backendPlugins: readonly string[] = [];
  if (health !== undefined) {
    portText = String(health.port);
    versionText = `v${health.version}`;
    dataDirText = health.dataDirName;
    dbPathText = health.dbPath;
    busLogText = health.busLogFile;
    webLogText = health.webLogFile;
    backendPlugins = health.plugins;
  }

  return (
    <antd.Drawer
      title="系统状态与设置中心"
      placement="right"
      size={520}
      open={open}
      onClose={() => setSettingsOpen({ open: false })}
      styles={{ wrapper: { maxWidth: '100vw' } }}
    >
      <div className="jb-settings-body">
        <section className="jb-settings-section" aria-label="外观主题设置">
          <div className="jb-settings-section__title">
            <span>外观主题</span>
            <antd.Segmented
              size="small"
              value={theme}
              options={[
                { label: '暗黑科技风', value: 'dark-tech' },
                { label: '极简浅色', value: 'light' },
              ]}
              onChange={(val) => {
                if (val === 'dark-tech' || val === 'light') {
                  setTheme({ theme: val });
                }
              }}
            />
          </div>
        </section>

        <section className="jb-settings-section" aria-label="服务与插件状态">
          <div className="jb-settings-section__title">
            <span>服务运行状态</span>
            <antd.Tag color={statusTagColor} style={{ marginInlineEnd: 0 }}>
              {statusText}
            </antd.Tag>
          </div>
          <div className="jb-settings-card">
            <div className="jb-settings-card__row">
              <span className="jb-settings-kv">版本：{versionText}</span>
              <span className="jb-settings-kv">端口：{portText}</span>
              <span className="jb-settings-kv">数据目录：{dataDirText}</span>
            </div>
            <div className="jb-settings-card__row">
              <span>后端插件 ({String(backendPlugins.length)})：</span>
            </div>
            <div>
              {backendPlugins.map((name) => (
                <antd.Tag key={name} color="blue" style={{ marginBottom: 4 }}>
                  {name}
                </antd.Tag>
              ))}
            </div>
            <div className="jb-settings-card__row">
              <span>前端 WebBus 插件 ({String(webPlugins.length)})：</span>
            </div>
            <div>
              {webPlugins.map((item) => (
                <antd.Tag key={item.id} color="cyan" style={{ marginBottom: 4 }}>
                  {item.id} · {item.name}
                </antd.Tag>
              ))}
            </div>
          </div>
        </section>

        <section className="jb-settings-section" aria-label="数据库与三轨日志路径">
          <div className="jb-settings-section__title">
            <span>数据库与三轨日志路径</span>
          </div>
          <div className="jb-settings-card">
            <span className="jb-settings-kv">SQLite 主库：{dbPathText}</span>
            <span className="jb-settings-kv">总日志：{busLogText}</span>
            <span className="jb-settings-kv">会话切片：logs/sessions/&lt;20位id&gt;.log</span>
            <span className="jb-settings-kv">前端日志：{webLogText}</span>
          </div>
        </section>

        <section className="jb-settings-section" aria-label="脱敏配置快照">
          <div className="jb-settings-section__title">
            <span>脱敏配置快照</span>
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={reloadingSettings || loadingSettings}
              onClick={() => {
                void reloadServerConfig().then(async () => {
                  await loadHealth({ silent: true });
                  await loadBots({ silent: true });
                  void antdMsg.success('已重读 config.yaml 并刷新脱敏快照');
                });
              }}
            >
              重载 config.yaml
            </antd.Button>
          </div>

          <div className="jb-settings-card">
            <div className="jb-settings-card__row">
              <strong>模型供应商 ({String(providers.length)})</strong>
              <strong>配置机器人 ({String(bots.length)})</strong>
            </div>
            {providers.map((item) => (
              <div key={item.id} className="jb-settings-kv">
                {item.id} ({item.api}) · {item.baseUrl} · key: {item.apiKey}
              </div>
            ))}
          </div>

          {settingsSnapshot !== undefined && (
            <pre className="jb-settings-pre">{JSON.stringify(settingsSnapshot, null, 2)}</pre>
          )}
        </section>

        <section className="jb-settings-section" aria-label="远端访问令牌">
          <div className="jb-settings-section__title">
            <span>远端访问令牌（选填）</span>
          </div>
          <div className="jb-settings-card">
            <antd.Space.Compact style={{ width: '100%' }}>
              <antd.Input.Password
                size="small"
                value={tokenInput}
                placeholder="本机回环免填；远端访问输入 server.token"
                onChange={(ev) => setTokenInput(ev.target.value)}
              />
              <antd.Button
                size="small"
                type="primary"
                onClick={() => {
                  apiClient.saveAuthToken({ token: tokenInput });
                  void antdMsg.success('访问令牌已保存');
                }}
              >
                保存
              </antd.Button>
            </antd.Space.Compact>
          </div>
        </section>
      </div>
    </antd.Drawer>
  );
}
