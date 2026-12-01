/**
 * JimuBots #366 调用栈分层文档极简单行顶栏（apps/stack-doc/StackDocTopBar.tsx）：
 * 1. 左侧：「积木」徽章 + 并排胶囊标签（启动链路 / 对话链路 (N) / 架构评审）+ 上下文记录下拉（或已导入快照与「返回实时」按钮）；
 * 2. 右侧：搜索框 + 刷新 + 一键「💾 导出」/「📂 导入」快照回放 + 灰化密钥开关 + 浅/深色切换 + `⋯` 设置弹层；
 * 3. 严格保持 48px 单行高度，彻底移除冗余的展开层级下拉。
 */
import * as React from 'react';
import type {
  StackDocBootSummary,
  StackDocTurnSummary,
} from '../../src/types/StackDoc.ts';
import * as stackDocView from './StackDocView.ts';

/** 顶层视图标签枚举。 */
export type StackDocActiveTab = 'boot' | 'turn' | 'review';

/** 顶部单行工具栏组件属性。 */
export interface StackDocTopBarProps {
  readonly activeTab: StackDocActiveTab;                                    /** 当前激活标签 */
  readonly hasTurnRuntimeSpans: boolean;                                    /** 对话链路当前是否包含运行时跨度 */
  readonly executedOnlyOnTurn: boolean;                                     /** 对话链路是否开启「仅看本轮走过的」过滤 */
  readonly isImported: boolean;                                             /** 当前是否处于导入快照回放态 */
  readonly isOfflineFile: boolean;                                          /** 是否为 file:// 离线协议 */
  readonly hasBundle: boolean;                                              /** 是否已加载调用栈数据包 */
  readonly loadingLive: boolean;                                            /** 是否正在刷新实时数据 */
  readonly maskSecrets: boolean;                                            /** 是否启用灰化密钥模式 */
  readonly theme: 'dark' | 'light';                                         /** 当前界面主题 */
  readonly versionText: string;                                             /** 版本与提交短哈希文案 */
  readonly bootSummary: StackDocBootSummary | null;                         /** 当前进程启动摘要 */
  readonly turns: readonly StackDocTurnSummary[];                           /** 最近捕获单轮用户消息列表 */
  readonly selectedTurnId: string;                                          /** 当前选中的单轮消息 ID */
  readonly importedSourceLabel: string;                                     /** 导入快照来源名称 */
  readonly searchQuery: string;                                             /** 关键词搜索输入 */
  readonly exportedFlash: boolean;                                          /** 导出成功短时反馈态 */
  readonly importOpen: boolean;                                             /** 导入弹窗是否打开 */
  readonly settingsOpen: boolean;                                           /** 设置弹层是否打开 */
  readonly serverSourceRoot: string;                                        /** 服务端探测到的源码根路径 */
  readonly customSourceRoot: string;                                        /** 本地手动覆盖的源码根路径 */
  readonly authToken: string;                                               /** 可选远端 Bearer 令牌 */
  readonly searchInputRef: React.RefObject<HTMLInputElement | null>;        /** 搜索框 DOM 引用 */
  readonly sourceRootInputRef: React.RefObject<HTMLInputElement | null>;    /** 源码路径输入框引用 */
  readonly settingsMenuRef: React.RefObject<HTMLDivElement | null>;         /** 设置弹层容器引用 */
  readonly onSelectTab: (tab: StackDocActiveTab) => void;                   /** 切换顶层标签回调 */
  readonly onSelectTurn: (turnId: string) => void;                          /** 切换对话轮次回调 */
  readonly onToggleExecutedOnlyOnTurn: () => void;                          /** 切换对话链路「仅看走过的 / 显示全部分支」回调 */
  readonly onReturnToLive: () => void;                                      /** 退出快照模式返回实时回调 */
  readonly onChangeSearch: (query: string) => void;                         /** 搜索关键词变更回调 */
  readonly onRefreshLive: () => void;                                       /** 刷新实时捕获数据回调 */
  readonly onExportSnapshot: () => void;                                    /** 一键导出 JSON 快照回调 */
  readonly onOpenImport: () => void;                                        /** 打开导入 JSON 弹窗回调 */
  readonly onToggleMaskSecrets: () => void;                                 /** 切换灰化密钥回调 */
  readonly onToggleTheme: () => void;                                       /** 切换深浅色主题回调 */
  readonly onToggleSettings: () => void;                                    /** 开关设置弹层回调 */
  readonly onChangeSourceRoot: (val: string) => void;                       /** 修改自定义源码根路径回调 */
  readonly onChangeAuthToken: (val: string) => void;                        /** 修改 Bearer 令牌回调 */
}

/**
 * 渲染 JimuBots Stack-Doc v5 单行顶部工具栏。
 * @param props 顶栏属性。
 * @returns React 元素。
 */
export function StackDocTopBar(props: StackDocTopBarProps): React.ReactElement {
  const { activeTab, isImported, isOfflineFile } = props;

  return (
    <header className="sd-topbar" aria-label="调用栈顶部工具栏">
      <div className="sd-topbar-left">
        <span className="sd-logo" title={`JimuBots 调用栈文档 · ${props.versionText}`}>积木</span>

        <div className="sd-tabs" role="tablist" aria-label="调用链路视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'boot'}
            className={activeTab === 'boot' ? 'sd-tab is-active' : 'sd-tab'}
            onClick={() => props.onSelectTab('boot')}
          >
            启动链路
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'turn'}
            className={activeTab === 'turn' ? 'sd-tab is-active' : 'sd-tab'}
            onClick={() => props.onSelectTab('turn')}
          >
            <span>对话链路</span>
            {!isImported && props.turns.length > 0 && (
              <span className="sd-tab-count">({String(props.turns.length)})</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'review'}
            className={activeTab === 'review' ? 'sd-tab is-active' : 'sd-tab'}
            onClick={() => props.onSelectTab('review')}
          >
            架构评审
          </button>
        </div>

        {!isImported && activeTab === 'boot' && (
          <select
            className="sd-select sd-select-context"
            aria-label="启动记录上下文"
            value="current"
            onChange={() => undefined}
          >
            <option value="current">
              {stackDocView.formatBootOptionLabel(props.bootSummary)}
            </option>
          </select>
        )}

        {!isImported && activeTab === 'turn' && (
          <select
            className="sd-select sd-select-context"
            aria-label="选择对话轮次"
            value={props.selectedTurnId}
            onChange={(ev) => props.onSelectTurn(ev.target.value)}
          >
            {props.turns.length === 0 && (
              <option value="">暂无捕获对话（发送 #调试 可触发全链路采集）</option>
            )}
            {props.turns.map((turn) => (
              <option key={turn.turnId} value={turn.turnId}>
                {stackDocView.formatTurnOptionLabel(turn)}
              </option>
            ))}
          </select>
        )}

        {isImported && (
          <div className="sd-imported-bar" role="status">
            <span
              className="sd-imported-badge"
              title={
                props.importedSourceLabel.length > 0
                  ? `快照来源：${props.importedSourceLabel}`
                  : '已导入本地 JSON 快照'
              }
            >
              已导入快照
            </span>
            <button
              type="button"
              className="sd-btn sd-btn-return-live"
              onClick={props.onReturnToLive}
            >
              返回实时
            </button>
          </div>
        )}

        {activeTab === 'turn' && props.hasTurnRuntimeSpans && (
          <button
            type="button"
            className={
              props.executedOnlyOnTurn
                ? 'sd-btn sd-btn-executed-only is-active'
                : 'sd-btn sd-btn-executed-only'
            }
            aria-pressed={props.executedOnlyOnTurn}
            title={
              props.executedOnlyOnTurn
                ? '当前仅展示本轮实际走过的调用分支，点击查看完整静态分支图'
                : '当前展示全部分支，点击切回仅看本轮走过的'
            }
            onClick={props.onToggleExecutedOnlyOnTurn}
          >
            {props.executedOnlyOnTurn ? '✓ 仅看走过的' : '显示全部分支'}
          </button>
        )}
      </div>

      <div className="sd-topbar-right">
        {activeTab !== 'review' && (
          <input
            ref={props.searchInputRef}
            type="search"
            className="sd-search"
            placeholder="搜索函数 / 文件 / 变量"
            aria-label="搜索调用栈节点"
            value={props.searchQuery}
            onChange={(ev) => props.onChangeSearch(ev.target.value)}
          />
        )}

        {!isOfflineFile && !isImported && activeTab !== 'review' && (
          <button
            type="button"
            className="sd-btn"
            disabled={props.loadingLive}
            title="刷新实时捕获数据"
            onClick={props.onRefreshLive}
          >
            {props.loadingLive ? '同步中…' : '⟳ 刷新'}
          </button>
        )}

        {props.hasBundle && (
          <button
            type="button"
            className={props.exportedFlash ? 'sd-btn sd-btn-primary' : 'sd-btn'}
            title={
              props.maskSecrets
                ? '导出当前快照 JSON（已开启灰化密钥，将自动脱敏所有敏感字段）'
                : '导出当前查看的调用栈快照为 JSON 文件'
            }
            onClick={props.onExportSnapshot}
          >
            {props.exportedFlash ? '✓ 已导出' : '💾 导出'}
          </button>
        )}

        <button
          type="button"
          className={props.importOpen ? 'sd-btn sd-btn-primary' : 'sd-btn'}
          title="导入本地 .json 快照文件或粘贴 JSON 离线回放"
          onClick={props.onOpenImport}
        >
          📂 导入
        </button>

        {activeTab !== 'review' && (
          <button
            type="button"
            className={props.maskSecrets ? 'sd-btn sd-btn-mask is-active' : 'sd-btn sd-btn-mask'}
            title={
              props.maskSecrets
                ? '当前已灰化密钥，点击恢复本机明文显示'
                : '一键灰化所有敏感密钥（适合截图、录屏或脱敏导出）'
            }
            onClick={props.onToggleMaskSecrets}
          >
            {props.maskSecrets ? '👁 显示明文' : '🙈 灰化密钥'}
          </button>
        )}

        <button
          type="button"
          className="sd-btn sd-btn-icon"
          title={props.theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
          onClick={props.onToggleTheme}
        >
          {props.theme === 'dark' ? '☀ 浅色' : '☾ 深色'}
        </button>

        <div className="sd-settings-wrap" ref={props.settingsMenuRef}>
          <button
            type="button"
            className={props.settingsOpen ? 'sd-btn sd-btn-more is-active' : 'sd-btn sd-btn-more'}
            aria-label="更多设置"
            aria-expanded={props.settingsOpen}
            title="更多设置"
            onClick={props.onToggleSettings}
          >
            ⋯
          </button>

          {props.settingsOpen && (
            <div className="sd-popover" role="dialog" aria-label="调用栈设置">
              <div className="sd-popover-head">
                <span className="sd-popover-title">设置</span>
                <span className="sd-popover-ver sd-mono">{props.versionText}</span>
              </div>

              <label className="sd-popover-field">
                <span>本机源码根目录（VS Code 跳转）</span>
                <input
                  ref={props.sourceRootInputRef}
                  type="text"
                  className="sd-popover-input sd-mono"
                  placeholder={props.serverSourceRoot || '例如 C:/workspace/jimubots'}
                  value={props.customSourceRoot}
                  onChange={(ev) => props.onChangeSourceRoot(ev.target.value)}
                />
              </label>

              {!isOfflineFile && (
                <label className="sd-popover-field">
                  <span>可选 Bearer 令牌</span>
                  <input
                    type="password"
                    className="sd-popover-input"
                    placeholder="远端访问时填写管理员令牌"
                    value={props.authToken}
                    onChange={(ev) => props.onChangeAuthToken(ev.target.value)}
                  />
                </label>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
