/**
 * 积木 AI 全屏「系统状态与设置中心」右侧分类面板子组件集（SettingsSections）：
 * 1. 拆分承载概览与伴生程序、模型供应商与思考档位、机器人与渠道、开发与源码映射、存储/主题/令牌 5 个板块；
 * 2. 严守单文件 <= 600 行与零三元/零 else 架构规范；
 * 3. 挂载方：web/plugins/settings/SettingsView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../types/Types.ts';

/** 脱敏供应商配置摘要。 */
export interface ProviderDigest {
  readonly id: string;       /** 供应商 ID */
  readonly api: string;      /** 上游协议类型 */
  readonly baseUrl: string;  /** 接口基址 */
  readonly apiKey: string;   /** 脱敏密钥文本 */
}

/** 概览与伴生程序板块属性。 */
export interface OverviewSectionProps {
  readonly statusTagColor: string;                         /** 主服务状态标签色 */
  readonly statusText: string;                             /** 主服务状态文案 */
  readonly versionText: string;                            /** 内核版本文本 */
  readonly portText: string;                               /** 监听端口文本 */
  readonly dataDirText: string;                            /** 运行数据目录名 */
  readonly backendPlugins: readonly string[];              /** 在线后端插件名单 */
  readonly companionCards: readonly types.ProgramStatusItem[]; /** 伴生程序状态卡片数据 */
  readonly loadingPrograms: boolean;                       /** 是否正在刷新伴生程序探测 */
  readonly onRefreshPrograms: () => void;                  /** 点击重新探测伴生程序回调 */
}

/**
 * 渲染「概览与伴生程序」板块（主服务状态、在线插件与 4 个伴生服务实时卡片）。
 * @param props 主服务摘要与伴生程序卡片属性。
 * @returns 概览板块 JSX 元素。
 */
export function OverviewSection(props: OverviewSectionProps): react.JSX.Element {
  return (
    <div className="jb-settings-stack">
      <section className="jb-settings-block" aria-label="主服务运行概览">
        <div className="jb-settings-block__head">
          <h3>主服务运行态与后端插件</h3>
          <antd.Tag color={props.statusTagColor} className="jb-tag-tight">
            {props.statusText}
          </antd.Tag>
        </div>
        <div className="jb-settings-metrics">
          <div className="jb-settings-metric">
            <span className="jb-settings-metric__k">内核版本</span>
            <strong className="jb-settings-metric__v">{props.versionText}</strong>
          </div>
          <div className="jb-settings-metric">
            <span className="jb-settings-metric__k">监听端口</span>
            <strong className="jb-settings-metric__v">:{props.portText}</strong>
          </div>
          <div className="jb-settings-metric">
            <span className="jb-settings-metric__k">数据目录</span>
            <strong className="jb-settings-metric__v">{props.dataDirText}</strong>
          </div>
          <div className="jb-settings-metric">
            <span className="jb-settings-metric__k">在线插件</span>
            <strong className="jb-settings-metric__v">{String(props.backendPlugins.length)} 个</strong>
          </div>
        </div>
        <div className="jb-settings-tags">
          {props.backendPlugins.map((name) => (
            <antd.Tag key={name} color="cyan" className="jb-tag-tight">
              {name}
            </antd.Tag>
          ))}
        </div>
      </section>

      <section className="jb-settings-block" aria-label="伴生程序生态状态">
        <div className="jb-settings-block__head">
          <h3>伴生程序状态（/api/programs）</h3>
          <antd.Button
            size="small"
            icon={<antdIcons.SyncOutlined />}
            loading={props.loadingPrograms}
            onClick={props.onRefreshPrograms}
          >
            重新探测
          </antd.Button>
        </div>
        <div className="jb-settings-grid">
          {props.companionCards.map((prog) => {
            let badgeColor = 'default';
            let badgeText = '离线 / 未连接';
            if (prog.online) {
              badgeColor = 'success';
              badgeText = '在线';
            }
            let verLabel = '';
            if (prog.version !== undefined && prog.version.length > 0) {
              verLabel = `v${prog.version}`;
            }
            return (
              <div key={prog.id} className="jb-companion-card" data-online={prog.online}>
                <div className="jb-companion-card__top">
                  <span className="jb-companion-card__name">
                    {prog.name}
                    <code className="jb-companion-card__port">:{String(prog.port)}</code>
                  </span>
                  <antd.Tag color={badgeColor} className="jb-tag-tight">
                    {badgeText}
                  </antd.Tag>
                </div>
                {prog.summary !== undefined && prog.summary.length > 0 && (
                  <div className="jb-companion-card__summary">{prog.summary}</div>
                )}
                {verLabel.length > 0 && <div className="jb-companion-card__meta">版本 {verLabel}</div>}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/** 模型供应商与思考档位板块属性。 */
export interface ModelsSectionProps {
  readonly providers: readonly ProviderDigest[];    /** 脱敏供应商列表 */
  readonly models: readonly types.ModelOptionItem[]; /** 实时可用模型及思考档位目录 */
}

/**
 * 渲染「模型供应商与思考档位」板块。
 * @param props 脱敏供应商清单与模型思考档位目录。
 * @returns 模型板块 JSX 元素。
 */
export function ModelsSection(props: ModelsSectionProps): react.JSX.Element {
  return (
    <div className="jb-settings-stack">
      <section className="jb-settings-block" aria-label="模型供应商脱敏快照">
        <div className="jb-settings-block__head">
          <h3>已配置模型供应商 ({String(props.providers.length)})</h3>
        </div>
        {props.providers.length === 0 && (
          <div className="jb-empty-hint">暂无供应商配置或配置快照尚未加载。</div>
        )}
        <div className="jb-settings-grid">
          {props.providers.map((item) => (
            <div key={item.id} className="jb-companion-card">
              <div className="jb-companion-card__top">
                <span className="jb-companion-card__name">{item.id}</span>
                <antd.Tag color="blue" className="jb-tag-tight">
                  {item.api}
                </antd.Tag>
              </div>
              <div className="jb-settings-kv">{item.baseUrl || '(默认上游地址)'}</div>
              <div className="jb-settings-kv">密钥：{item.apiKey}</div>
            </div>
          ))}
        </div>
      </section>

      <section className="jb-settings-block" aria-label="可用模型与思考档位矩阵">
        <div className="jb-settings-block__head">
          <h3>可用模型与思考档位探测表 ({String(props.models.length)})</h3>
          <span className="jb-settings-muted">默认自动启用最高档之下的次高思考档</span>
        </div>
        <div className="jb-settings-table-wrap">
          <table className="jb-settings-table">
            <thead>
              <tr>
                <th>模型标识</th>
                <th>供应商 / 协议</th>
                <th>支持思考档位</th>
                <th>默认次高档</th>
              </tr>
            </thead>
            <tbody>
              {props.models.map((item) => {
                const levels = item.reasoningLevels ?? [];
                let defaultTier = '—';
                if (item.defaultReasoningLevel !== undefined && item.defaultReasoningLevel.length > 0) {
                  defaultTier = item.defaultReasoningLevel;
                }
                return (
                  <tr key={item.id}>
                    <td className="jb-settings-mono">{item.id}</td>
                    <td>
                      {item.provider} · {item.api}
                    </td>
                    <td>
                      {levels.length === 0 && <span className="jb-settings-muted">不支持思考调节</span>}
                      {levels.length > 0 && (
                        <span className="jb-settings-tags">
                          {levels.map((lv) => (
                            <antd.Tag key={lv} color="cyan" className="jb-tag-tight">
                              {lv}
                            </antd.Tag>
                          ))}
                        </span>
                      )}
                    </td>
                    <td>
                      {defaultTier === '—' && <span className="jb-settings-muted">—</span>}
                      {defaultTier !== '—' && (
                        <antd.Tag color="success" className="jb-tag-tight">
                          {defaultTier}
                        </antd.Tag>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/** 机器人与渠道板块属性。 */
export interface BotsSectionProps {
  readonly bots: readonly types.BotProfile[]; /** 已配置的机器人列表 */
}

/**
 * 渲染「机器人与渠道」配置卡片列表板块。
 * @param props 机器人配置数组属性。
 * @returns 机器人板块 JSX 元素。
 */
export function BotsSection(props: BotsSectionProps): react.JSX.Element {
  return (
    <div className="jb-settings-stack">
      <section className="jb-settings-block" aria-label="机器人与渠道绑定状态">
        <div className="jb-settings-block__head">
          <h3>已配置机器人与多渠道绑定 ({String(props.bots.length)})</h3>
        </div>
        {props.bots.length === 0 && <div className="jb-empty-hint">暂无机器人配置条目。</div>}
        <div className="jb-settings-grid">
          {props.bots.map((bot) => {
            let relayText = '本地直连执行';
            if (bot.relayWorker !== undefined && bot.relayWorker.length > 0) {
              relayText = `外置中继：${bot.relayWorker}`;
            }
            let feishuTagColor = 'default';
            let feishuText = '未绑定飞书';
            if (bot.feishu !== undefined && bot.feishu.appIdMasked.length > 0) {
              feishuText = `飞书 ${bot.feishu.appIdMasked}`;
              if (bot.feishu.enabled) {
                feishuTagColor = 'success';
              }
              if (!bot.feishu.enabled) {
                feishuTagColor = 'warning';
                feishuText += '（已停用）';
              }
            }
            return (
              <div key={bot.id} className="jb-companion-card">
                <div className="jb-companion-card__top">
                  <span className="jb-companion-card__name">
                    {bot.name}
                    <code className="jb-companion-card__port">{bot.id}</code>
                  </span>
                  <antd.Tag color={feishuTagColor} className="jb-tag-tight">
                    {feishuText}
                  </antd.Tag>
                </div>
                <div className="jb-settings-kv">默认模型：{bot.model || '(继承全局)'}</div>
                <div className="jb-settings-kv">默认工作区：{bot.workspace || 'default'}</div>
                <div className="jb-settings-kv">执行模式：{relayText}</div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/** 开发与源码映射板块属性。 */
export interface DevSectionProps {
  readonly sourceAvailable: boolean;             /** 源码目录当前是否可用 */
  readonly sourceDirInput: string;               /** 源码根目录输入框值 */
  readonly editorPathInput: string;              /** 编辑器命令输入框值 */
  readonly savingDev: boolean;                   /** 是否正在保存提交 */
  readonly onChangeSourceDir: (val: string) => void;  /** 更新源码目录输入回调 */
  readonly onChangeEditorPath: (val: string) => void; /** 更新编辑器命令输入回调 */
  readonly onSave: () => void;                   /** 保存配置提交回调 */
}

/**
 * 渲染「开发与源码映射」编辑与状态检验板块。
 * @param props 开发表单输入值、源码可用标志与保存回调。
 * @returns 开发映射板块 JSX 元素。
 */
export function DevSection(props: DevSectionProps): react.JSX.Element {
  let sourceTagColor = 'warning';
  let sourceBadgeText = '源码未映射（仅放行 prompts/ 提示词跳转）';
  if (props.sourceAvailable) {
    sourceTagColor = 'success';
    sourceBadgeText = '源码可用 · 已开启轨迹 VSCode 直跳';
  }

  return (
    <div className="jb-settings-stack">
      <section className="jb-settings-block" aria-label="开发与源码映射设置">
        <div className="jb-settings-block__head">
          <h3>本地开发源码映射与编辑器配置</h3>
          <antd.Tag color={sourceTagColor} className="jb-tag-tight">
            {sourceBadgeText}
          </antd.Tag>
        </div>
        <p className="jb-settings-desc">
          仅当服务端命中有效源码目录（health.sourceAvailable = true）时，执行轨迹中的相对 src/
          路径才会展示并允许一键在 VSCode 打开；prompts/ 提示词快照始终可直接在应用内弹窗查看。
        </p>
        <div className="jb-settings-form">
          <div className="jb-settings-form__field">
            <label className="jb-settings-form__label" htmlFor="jb-dev-source-dir">
              源码根目录（dev.source_dir）
            </label>
            <antd.Input
              id="jb-dev-source-dir"
              value={props.sourceDirInput}
              placeholder="输入本机源码仓库根目录路径（留空则按运行目录探测）"
              onChange={(ev) => props.onChangeSourceDir(ev.target.value)}
            />
          </div>
          <div className="jb-settings-form__field">
            <label className="jb-settings-form__label" htmlFor="jb-dev-editor-path">
              编辑器命令（dev.editor_path）
            </label>
            <antd.Input
              id="jb-dev-editor-path"
              value={props.editorPathInput}
              placeholder="如 code.cmd 或 code"
              onChange={(ev) => props.onChangeEditorPath(ev.target.value)}
            />
          </div>
          <div className="jb-settings-form__actions">
            <antd.Button
              type="primary"
              icon={<antdIcons.SaveOutlined />}
              loading={props.savingDev}
              onClick={props.onSave}
            >
              保存开发映射配置
            </antd.Button>
          </div>
        </div>
      </section>
    </div>
  );
}

/** 存储、主题与访问令牌板块属性。 */
export interface StorageSectionProps {
  readonly theme: types.ThemeMode;                /** 当前激活外观主题 */
  readonly dbPathText: string;                    /** SQLite 数据库路径 */
  readonly dataDirText: string;                   /** 数据目录名称 */
  readonly logDirText: string;                    /** 日志根目录 */
  readonly busLogText: string;                    /** 总线日志路径 */
  readonly webLogText: string;                    /** 前端日志路径 */
  readonly tokenInput: string;                    /** 访问令牌输入框文本 */
  readonly onChangeTheme: (theme: types.ThemeMode) => void; /** 切换主题回调 */
  readonly onChangeToken: (token: string) => void; /** 修改访问令牌文本回调 */
  readonly onSaveToken: () => void;               /** 保存访问令牌回调 */
}

/**
 * 渲染「存储、主题与访问令牌」板块。
 * @param props 主题、路径信息与访问令牌回调属性。
 * @returns 存储与令牌板块 JSX 元素。
 */
export function StorageSection(props: StorageSectionProps): react.JSX.Element {
  return (
    <div className="jb-settings-stack">
      <section className="jb-settings-block" aria-label="界面外观主题设置">
        <div className="jb-settings-block__head">
          <h3>界面外观主题</h3>
          <antd.Segmented
            value={props.theme}
            options={[
              { label: '暗黑科技风', value: 'dark-tech' },
              { label: '极简浅色', value: 'light' },
            ]}
            onChange={(val) => {
              if (val === 'dark-tech' || val === 'light') {
                props.onChangeTheme(val);
              }
            }}
          />
        </div>
      </section>

      <section className="jb-settings-block" aria-label="存储与三轨日志路径">
        <div className="jb-settings-block__head">
          <h3>数据存储、知识库仓库与三轨日志路径</h3>
        </div>
        <div className="jb-settings-kv-list">
          <span className="jb-settings-kv">SQLite 主数据库：{props.dbPathText}</span>
          <span className="jb-settings-kv">知识库原生 Vault 目录：{props.dataDirText}/knowledge/</span>
          <span className="jb-settings-kv">日志根目录：{props.logDirText}/</span>
          <span className="jb-settings-kv">总线总日志：{props.busLogText}</span>
          <span className="jb-settings-kv">单会话轨迹切片：logs/sessions/&lt;20位id&gt;.log</span>
          <span className="jb-settings-kv">前端竖线日志：{props.webLogText}</span>
        </div>
      </section>

      <section className="jb-settings-block" aria-label="远端访问令牌设置">
        <div className="jb-settings-block__head">
          <h3>远端访问令牌（选填）</h3>
        </div>
        <antd.Space.Compact className="jb-full-width">
          <antd.Input.Password
            value={props.tokenInput}
            placeholder="本机回环免填；远端访问输入 server.token"
            onChange={(ev) => props.onChangeToken(ev.target.value)}
          />
          <antd.Button type="primary" onClick={props.onSaveToken}>
            保存令牌
          </antd.Button>
        </antd.Space.Compact>
      </section>
    </div>
  );
}
