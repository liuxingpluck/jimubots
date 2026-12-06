/**
 * 积木 AI 全屏系统状态与设置中心工作台（SettingsView）：
 * 1. 作为主导航第 5 页签全屏渲染（84% 宽 / 16% 水平留白），左侧提供 5 大分类导航：
 *    概览与伴生程序 / 模型供应商与思考档位 / 机器人与渠道 / 开发与源码映射 / 存储、主题与访问令牌；
 * 2. 具体分类内容区由同目录 SettingsSections.tsx 承接，保持单文件精简易维护；
 * 3. 挂载方：web/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as types from '../../types/Types.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as sections from './SettingsSections.tsx';

/** 设置页左侧分类导航唯一标识枚举。 */
type SettingsCategoryId = 'overview' | 'models' | 'bots' | 'dev' | 'storage';

/** 设置页左侧分类导航条目定义。 */
interface SettingsCategoryItem {
  readonly id: SettingsCategoryId;   /** 分类唯一标识 */
  readonly label: string;            /** 分类中文名称 */
  readonly desc: string;             /** 一句话分类说明 */
  readonly icon: react.JSX.Element;  /** Ant Design 分类图标 */
}

/** 左侧 5 大设置分类导航清单。 */
const SETTINGS_CATEGORIES: readonly SettingsCategoryItem[] = [
  {
    id: 'overview',
    label: '概览与伴生程序',
    desc: '主服务健康态、在线插件与周边服务',
    icon: <antdIcons.DashboardOutlined />,
  },
  {
    id: 'models',
    label: '模型供应商与思考档位',
    desc: '脱敏供应商凭证与次高默认思考档',
    icon: <antdIcons.ThunderboltOutlined />,
  },
  {
    id: 'bots',
    label: '机器人与渠道',
    desc: '机器人默认模型、工作区与飞书脱敏绑定',
    icon: <antdIcons.RobotOutlined />,
  },
  {
    id: 'dev',
    label: '开发与源码映射',
    desc: '源码根目录、编辑器命令与跳转开关',
    icon: <antdIcons.CodeOutlined />,
  },
  {
    id: 'storage',
    label: '存储、主题与访问令牌',
    desc: '主题模式、知识库目录、三轨日志与令牌',
    icon: <antdIcons.DatabaseOutlined />,
  },
];

/** 4 个核心伴生生态程序兜底元数据（当探测暂未返回时用于补齐卡片骨架）。 */
const DEFAULT_COMPANIONS: ReadonlyArray<{
  readonly id: string;      /** 程序唯一 ID */
  readonly name: string;    /** 展示名称 */
  readonly port: number;    /** 默认端口号 */
  readonly summary: string; /** 默认用途说明 */
}> = [
  { id: 'aobb', name: 'AOBB', port: 30098, summary: '无头浏览器自动化与网页上下文伴生服务' },
  { id: 'aobb-vision', name: 'aobb-vision', port: 30099, summary: '视觉截图识别与多模态 DOM 解析引擎' },
  { id: 'magpie', name: 'Magpie', port: 3425, summary: '模型网关代理与实时思考档位能力探测服务' },
  { id: 'vgr', name: 'VGR', port: 30188, summary: '向量记忆图谱与长期知识检索伴生服务' },
];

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
function extractProviders(input: {
  readonly settings: Record<string, unknown> | undefined;
}): readonly sections.ProviderDigest[] {
  if (input.settings === undefined) return [];

  const providersObj = toPlainDict({ value: input.settings.providers });
  const list: sections.ProviderDigest[] = [];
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
    if (baseUrlText.length === 0 && typeof cfg.baseUrl === 'string') {
      baseUrlText = cfg.baseUrl;
    }
    let apiKeyText = '(未配置)';
    if (typeof cfg.api_key === 'string' && cfg.api_key.length > 0) {
      apiKeyText = cfg.api_key;
    }
    if (apiKeyText === '(未配置)' && typeof cfg.apiKey === 'string' && cfg.apiKey.length > 0) {
      apiKeyText = cfg.apiKey;
    }
    list.push({ id, api: apiText, baseUrl: baseUrlText, apiKey: apiKeyText });
  }
  return list;
}

/**
 * 从脱敏配置快照安全读取开发配置默认值（sourceDir / editorPath）。
 * @param input 脱敏配置字典。
 * @returns 开发配置字段摘要。
 */
function extractDevFields(input: {
  readonly settings: Record<string, unknown> | undefined;
}): {
  readonly sourceDir: string;  /** 当前配置的源码根目录 */
  readonly editorPath: string; /** 当前配置的编辑器命令 */
} {
  if (input.settings === undefined) return { sourceDir: '', editorPath: '' };

  const devObj = toPlainDict({ value: input.settings.dev });
  let sourceDir = '';
  if (typeof devObj.source_dir === 'string') {
    sourceDir = devObj.source_dir.trim();
  }
  if (sourceDir.length === 0 && typeof devObj.sourceDir === 'string') {
    sourceDir = devObj.sourceDir.trim();
  }
  let editorPath = '';
  if (typeof devObj.editor_path === 'string') {
    editorPath = devObj.editor_path.trim();
  }
  if (editorPath.length === 0 && typeof devObj.editorPath === 'string') {
    editorPath = devObj.editorPath.trim();
  }
  return { sourceDir, editorPath };
}

/**
 * 合并服务端返回的实时伴生程序列表与默认 4 大生态伴生服务卡片。
 * @param input 实时拉取到的程序状态列表。
 * @returns 完整有序的伴生程序状态卡片数据。
 */
function mergeCompanionPrograms(input: {
  readonly liveList: readonly types.ProgramStatusItem[];
}): readonly types.ProgramStatusItem[] {
  const byKey = new Map<string, types.ProgramStatusItem>();
  for (const item of input.liveList) {
    byKey.set(item.id.toLowerCase(), item);
  }
  const merged: types.ProgramStatusItem[] = [];
  const consumedIds = new Set<string>();
  for (const def of DEFAULT_COMPANIONS) {
    let hit = byKey.get(def.id.toLowerCase());
    if (hit === undefined) {
      hit = input.liveList.find((item) => item.port === def.port);
    }
    if (hit !== undefined) {
      consumedIds.add(hit.id.toLowerCase());
      let resolvedSummary = def.summary;
      if (hit.summary !== undefined && hit.summary.length > 0) {
        resolvedSummary = hit.summary;
      }
      let resolvedPort = def.port;
      if (hit.port > 0) {
        resolvedPort = hit.port;
      }
      merged.push({
        id: hit.id,
        name: hit.name,
        port: resolvedPort,
        online: hit.online,
        version: hit.version,
        summary: resolvedSummary,
      });
      continue;
    }
    merged.push({
      id: def.id,
      name: def.name,
      port: def.port,
      online: false,
      summary: def.summary,
    });
  }
  for (const extra of input.liveList) {
    if (!consumedIds.has(extra.id.toLowerCase())) {
      merged.push(extra);
    }
  }
  return merged;
}

/**
 * 渲染独立全屏「系统状态与设置中心」主视图。
 * 挂载方：web/App.tsx。
 * @returns 全屏系统设置工作台 JSX 元素。
 */
export function SettingsView(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅全局状态与本地伴生程序、开发配置编辑态
  //==========================================================
  const [activeCategory, setActiveCategory] = react.useState<SettingsCategoryId>('overview');
  const [programs, setPrograms] = react.useState<readonly types.ProgramStatusItem[]>([]);
  const [loadingPrograms, setLoadingPrograms] = react.useState<boolean>(false);
  const [sourceDirInput, setSourceDirInput] = react.useState<string>('');
  const [editorPathInput, setEditorPathInput] = react.useState<string>('code.cmd');
  const [devFormDirty, setDevFormDirty] = react.useState<boolean>(false);
  const [savingDev, setSavingDev] = react.useState<boolean>(false);
  const [tokenInput, setTokenInput] = react.useState<string>(() => apiClient.getSavedAuthToken());

  const theme = uiStoreMod.useUiStore((state) => state.theme);
  const settingsSnapshot = uiStoreMod.useUiStore((state) => state.settingsSnapshot);
  const loadingSettings = uiStoreMod.useUiStore((state) => state.loadingSettings);
  const reloadingSettings = uiStoreMod.useUiStore((state) => state.reloadingSettings);
  const setTheme = uiStoreMod.useUiStore((state) => state.setTheme);
  const loadSettingsSnapshot = uiStoreMod.useUiStore((state) => state.loadSettingsSnapshot);
  const reloadServerConfig = uiStoreMod.useUiStore((state) => state.reloadServerConfig);

  const health = botStoreMod.useBotStore((state) => state.health);
  const online = botStoreMod.useBotStore((state) => state.online);
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const models = botStoreMod.useBotStore((state) => state.models);
  const loadHealth = botStoreMod.useBotStore((state) => state.loadHealth);
  const loadBots = botStoreMod.useBotStore((state) => state.loadBots);
  const loadModels = botStoreMod.useBotStore((state) => state.loadModels);

  const refreshPrograms = react.useCallback(async (input?: { readonly silent?: boolean }): Promise<void> => {
    setLoadingPrograms(true);
    try {
      const list = await apiClient.fetchPrograms({ silent: input?.silent });
      setPrograms(list);
    } catch {
      setPrograms([]);
    } finally {
      setLoadingPrograms(false);
    }
  }, []);

  react.useEffect(() => {
    setTokenInput(apiClient.getSavedAuthToken());
    void loadSettingsSnapshot({ silent: true });
    void loadHealth({ silent: true });
    void loadModels({ silent: true });
    void loadBots({ silent: true });
    void refreshPrograms({ silent: true });
  }, [loadSettingsSnapshot, loadHealth, loadModels, loadBots, refreshPrograms]);

  const devFields = extractDevFields({ settings: settingsSnapshot });
  react.useEffect(() => {
    if (devFormDirty || settingsSnapshot === undefined) return;

    setSourceDirInput(devFields.sourceDir);
    if (devFields.editorPath.length > 0) {
      setEditorPathInput(devFields.editorPath);
      return;
    }
    setEditorPathInput('code.cmd');
  }, [devFormDirty, settingsSnapshot, devFields.sourceDir, devFields.editorPath]);

  //==========================================================
  //  2. 绑定配置重载与开发源码映射保存交互处理器
  //==========================================================
  const handleReloadConfig = async (): Promise<void> => {
    await reloadServerConfig();
    await Promise.all([
      loadHealth({ silent: true }),
      loadBots({ silent: true }),
      loadModels({ silent: true }),
      refreshPrograms({ silent: true }),
    ]);
    setDevFormDirty(false);
    void antdMsg.success('已重读 config.yaml 并刷新全站运行态');
  };

  const handleSaveDevSettings = async (): Promise<void> => {
    if (savingDev) return;

    setSavingDev(true);
    try {
      const res = await apiClient.updateDevSettings({
        sourceDir: sourceDirInput,
        editorPath: editorPathInput,
      });
      await Promise.all([
        loadHealth({ silent: true }),
        loadSettingsSnapshot({ silent: true }),
      ]);
      setDevFormDirty(false);
      if (res.sourceAvailable === true) {
        void antdMsg.success('已保存开发配置，源码映射已激活');
        return;
      }
      void antdMsg.success('已保存开发源码与编辑器配置');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存开发映射配置失败' }));
    } finally {
      setSavingDev(false);
    }
  };

  //==========================================================
  //  3. 组装基础运行态、供应商与伴生程序卡片视图模型
  //==========================================================
  const providers = extractProviders({ settings: settingsSnapshot });
  const companionCards = mergeCompanionPrograms({ liveList: programs });
  const sourceAvailable = health !== undefined && health.sourceAvailable === true;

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
  let logDirText = 'logs';
  let busLogText = '-';
  let webLogText = '-';
  let backendPlugins: readonly string[] = [];
  if (health !== undefined) {
    portText = String(health.port);
    versionText = `v${health.version}`;
    dataDirText = health.dataDirName;
    dbPathText = health.dbPath;
    logDirText = health.logDir;
    busLogText = health.busLogFile;
    webLogText = health.webLogFile;
    backendPlugins = health.plugins;
  }

  //==========================================================
  //  4. 渲染 84% 居中宽屏工作区、左侧分类导航与五大分类内容区
  //==========================================================
  return (
    <main className="jb-settings-page" aria-label="系统状态与设置中心">
      <div className="jb-settings-page__container">
        <header className="jb-settings-page__header">
          <div className="jb-settings-page__heading">
            <h2 className="jb-settings-page__title">系统状态与设置中心</h2>
            <p className="jb-settings-page__subtitle">
              集中管理伴生程序探活、供应商思考档位、机器人渠道、源码映射与本地存储安全边界
            </p>
          </div>
          <div className="jb-settings-page__header-actions">
            <antd.Tag color={statusTagColor} className="jb-tag-tight">
              {statusText} · :{portText}
            </antd.Tag>
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={reloadingSettings || loadingSettings}
              onClick={() => void handleReloadConfig()}
            >
              重载 config.yaml
            </antd.Button>
          </div>
        </header>

        <div className="jb-settings-page__layout">
          <nav className="jb-settings-nav" aria-label="设置分类导航">
            {SETTINGS_CATEGORIES.map((cat) => {
              const isActive = activeCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className="jb-settings-nav__item"
                  data-active={isActive}
                  onClick={() => setActiveCategory(cat.id)}
                >
                  <span className="jb-settings-nav__icon" aria-hidden="true">
                    {cat.icon}
                  </span>
                  <span className="jb-settings-nav__text">
                    <span className="jb-settings-nav__label">{cat.label}</span>
                    <span className="jb-settings-nav__desc">{cat.desc}</span>
                  </span>
                </button>
              );
            })}
          </nav>

          <div className="jb-settings-panel">
            {activeCategory === 'overview' && (
              <sections.OverviewSection
                statusTagColor={statusTagColor}
                statusText={statusText}
                versionText={versionText}
                portText={portText}
                dataDirText={dataDirText}
                backendPlugins={backendPlugins}
                companionCards={companionCards}
                loadingPrograms={loadingPrograms}
                onRefreshPrograms={() => void refreshPrograms({ silent: false })}
              />
            )}

            {activeCategory === 'models' && (
              <sections.ModelsSection providers={providers} models={models} />
            )}

            {activeCategory === 'bots' && <sections.BotsSection bots={bots} />}

            {activeCategory === 'dev' && (
              <sections.DevSection
                sourceAvailable={sourceAvailable}
                sourceDirInput={sourceDirInput}
                editorPathInput={editorPathInput}
                savingDev={savingDev}
                onChangeSourceDir={(val) => {
                  setDevFormDirty(true);
                  setSourceDirInput(val);
                }}
                onChangeEditorPath={(val) => {
                  setDevFormDirty(true);
                  setEditorPathInput(val);
                }}
                onSave={() => void handleSaveDevSettings()}
              />
            )}

            {activeCategory === 'storage' && (
              <sections.StorageSection
                theme={theme}
                dbPathText={dbPathText}
                dataDirText={dataDirText}
                logDirText={logDirText}
                busLogText={busLogText}
                webLogText={webLogText}
                tokenInput={tokenInput}
                onChangeTheme={(nextTheme) => setTheme({ theme: nextTheme })}
                onChangeToken={(nextToken) => setTokenInput(nextToken)}
                onSaveToken={() => {
                  apiClient.saveAuthToken({ token: tokenInput });
                  void antdMsg.success('访问令牌已保存');
                }}
              />
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
