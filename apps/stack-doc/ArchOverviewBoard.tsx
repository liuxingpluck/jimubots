/**
 * JimuBots #371 Stack-Doc v7「核心底座 + 插件插槽总览板」交互组件（apps/stack-doc/ArchOverviewBoard.tsx）：
 * 1. 核心底座卡片（4 文件纯总线）：实时展示 `Main.ts / Resources.ts / Sessions.ts / Tools.ts` 纯代码行数/预算与 4 大关口流转带；
 * 2. 插件插槽分组矩阵：按「外部渠道 / 核心与能力 / 观测与调试」3 组展示所有生产插件的职责、关口、服务与事件；
 * 3. 零 `...` 截断，点击任意关口可高亮过滤挂载插件，点击任意插件卡片可原地展开链上节点或一键跳转至启动/对话链路筛选。
 */
import * as React from 'react';
import type { StackDocBundle, StackDocChainId } from '../../src/types/StackDoc.ts';
import type { PluginSlotCardModel } from './ArchSlotModel.ts';
import * as archSlotModel from './ArchSlotModel.ts';

/** 总览板组件属性。 */
export interface ArchOverviewBoardProps {
  readonly bundle: StackDocBundle;                                                 /** 当前调用栈完整数据包 */
  readonly onInspectPluginInChain: (pluginName: string, chainId: StackDocChainId) => void; /** 一键跳转至对应链路并筛选该插件 */
}

/** 矩阵筛选模式枚举。 */
type SlotFilterMode = 'all' | 'gated' | 'on_chain';

/**
 * 渲染单个插件插槽卡片（零截断展示职责、关口、服务、监听事件与可展开链路节点）。
 * @param props 卡片属性。
 * @returns React 元素。
 */
function PluginSlotCard(props: {
  readonly plugin: PluginSlotCardModel;
  readonly isExpanded: boolean;
  readonly activeGateFilter: string;
  readonly onToggleExpand: (pluginName: string) => void;
  readonly onInspectPluginInChain: (pluginName: string, chainId: StackDocChainId) => void;
}): React.ReactElement {
  const { plugin, isExpanded, activeGateFilter } = props;
  const isSecurityGate = plugin.name === 'security-gate';
  const totalChainMatches = plugin.bootMatches.length + plugin.turnMatches.length;

  return (
    <article
      className={
        isSecurityGate
          ? 'sd-plugin-card is-highlight-gate'
          : isExpanded
            ? 'sd-plugin-card is-expanded'
            : 'sd-plugin-card'
      }
      data-plugin={plugin.name}
    >
      <div className="sd-plugin-card-head">
        <div className="sd-plugin-title-row">
          <strong className="sd-plugin-name sd-mono">{plugin.name}</strong>
          <span className={isSecurityGate ? 'sd-role-tag is-security' : 'sd-role-tag'}>
            {plugin.roleBadge}
          </span>
          <span className="sd-layer-tag sd-mono">
            {plugin.layer} · v{plugin.version}
          </span>
        </div>
        <div className="sd-plugin-status-row">
          {plugin.isRuntimeLoaded && (
            <span className="sd-loaded-badge" title="本次运行已真实加载挂载">
              ● 已加载
            </span>
          )}
          <span className="sd-rt-counts sd-mono">
            路由 {String(plugin.routeCount)} · 工具 {String(plugin.toolCount)}
          </span>
        </div>
      </div>

      <p className="sd-plugin-summary">{plugin.summary}</p>

      {plugin.highlightCallout.length > 0 && (
        <div className={isSecurityGate ? 'sd-plugin-callout is-security' : 'sd-plugin-callout'}>
          {plugin.highlightCallout}
        </div>
      )}

      <div className="sd-plugin-meta-rows">
        <div className="sd-plugin-meta-row">
          <span className="sd-plugin-meta-label">挂载关口</span>
          <div className="sd-pill-wrap">
            {plugin.gates.length === 0 && <span className="sd-pill sd-pill-muted">无（非关口插件）</span>}
            {plugin.gates.map((gate) => (
              <span
                key={gate}
                className={
                  activeGateFilter === gate
                    ? 'sd-pill sd-pill-gate is-matched sd-mono'
                    : 'sd-pill sd-pill-gate sd-mono'
                }
              >
                {gate}
              </span>
            ))}
          </div>
        </div>

        <div className="sd-plugin-meta-row">
          <span className="sd-plugin-meta-label">提供服务</span>
          <div className="sd-pill-wrap">
            {plugin.services.length === 0 && <span className="sd-pill sd-pill-muted">无对外服务</span>}
            {plugin.services.map((svc) => (
              <span key={svc} className="sd-pill sd-pill-service sd-mono">
                {svc}
              </span>
            ))}
          </div>
        </div>

        <div className="sd-plugin-meta-row">
          <span className="sd-plugin-meta-label">监听事件</span>
          <div className="sd-pill-wrap">
            {plugin.events.length === 0 && <span className="sd-pill sd-pill-muted">无事件监听</span>}
            {plugin.events.map((ev) => (
              <span key={ev} className="sd-pill sd-pill-event sd-mono">
                {ev}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="sd-plugin-card-foot">
        <button
          type="button"
          className="sd-btn sd-plugin-expand-btn"
          aria-expanded={isExpanded}
          onClick={() => props.onToggleExpand(plugin.name)}
        >
          <span>{isExpanded ? '▾ 收起链上节点' : '▸ 展开链上节点'}</span>
          <span className="sd-mono">
            （启动 {String(plugin.bootMatches.length)} · 对话 {String(plugin.turnMatches.length)}）
          </span>
        </button>

        <div className="sd-plugin-jump-actions">
          {plugin.bootMatches.length > 0 && (
            <button
              type="button"
              className="sd-btn sd-btn-mini"
              title={`切到启动链路并筛选 ${plugin.name} 相关节点`}
              onClick={() => props.onInspectPluginInChain(plugin.name, 'boot')}
            >
              启动链筛选
            </button>
          )}
          {plugin.turnMatches.length > 0 && (
            <button
              type="button"
              className="sd-btn sd-btn-mini sd-btn-primary"
              title={`切到对话链路并筛选 ${plugin.name} 相关节点`}
              onClick={() => props.onInspectPluginInChain(plugin.name, 'turn')}
            >
              对话链筛选
            </button>
          )}
        </div>
      </div>

      {isExpanded && (
        <div className="sd-plugin-expanded">
          {totalChainMatches === 0 && (
            <div className="sd-plugin-expanded-empty">
              该插件主要通过服务调用或独立 HTTP 路由参与运行，当前静态双链未直接展开其内部调用点。
            </div>
          )}

          {plugin.bootMatches.length > 0 && (
            <div className="sd-plugin-node-group">
              <div className="sd-plugin-node-group-head">
                <strong>启动链路关联节点（{String(plugin.bootMatches.length)}）</strong>
                <button
                  type="button"
                  className="sd-btn sd-btn-mini"
                  onClick={() => props.onInspectPluginInChain(plugin.name, 'boot')}
                >
                  在启动链路中查看 →
                </button>
              </div>
              <ul className="sd-plugin-node-list">
                {plugin.bootMatches.map((item) => (
                  <li key={`${item.chainId}:${item.nodeId}`} className="sd-plugin-node-item">
                    <span className={item.executed ? 'sd-node-dot is-hit' : 'sd-node-dot'} />
                    <code className="sd-mono">{item.symbol}</code>
                    {item.eventName.length > 0 && (
                      <span className="sd-pill sd-pill-event sd-mono">{item.eventName}</span>
                    )}
                    <span className="sd-plugin-node-loc sd-mono">
                      {item.file}
                      {item.startLine > 0 ? `:${String(item.startLine)}` : ''}
                    </span>
                    <span className="sd-plugin-node-doc">{item.docSummary}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {plugin.turnMatches.length > 0 && (
            <div className="sd-plugin-node-group">
              <div className="sd-plugin-node-group-head">
                <strong>对话链路关联节点（{String(plugin.turnMatches.length)}）</strong>
                <button
                  type="button"
                  className="sd-btn sd-btn-mini sd-btn-primary"
                  onClick={() => props.onInspectPluginInChain(plugin.name, 'turn')}
                >
                  在对话链路中查看 →
                </button>
              </div>
              <ul className="sd-plugin-node-list">
                {plugin.turnMatches.map((item) => (
                  <li key={`${item.chainId}:${item.nodeId}`} className="sd-plugin-node-item">
                    <span className={item.executed ? 'sd-node-dot is-hit' : 'sd-node-dot'} />
                    <code className="sd-mono">{item.symbol}</code>
                    {item.eventName.length > 0 && (
                      <span className="sd-pill sd-pill-gate sd-mono">{item.eventName}</span>
                    )}
                    <span className="sd-plugin-node-loc sd-mono">
                      {item.file}
                      {item.startLine > 0 ? `:${String(item.startLine)}` : ''}
                    </span>
                    <span className="sd-plugin-node-doc">{item.docSummary}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * 渲染 Stack-Doc v7「核心底座 + 插件插槽总览板」。
 * @param props 数据包与跳转筛选回调。
 * @returns React 元素。
 */
export function ArchOverviewBoard(props: ArchOverviewBoardProps): React.ReactElement {
  const model = React.useMemo(() => archSlotModel.buildArchOverviewModel(props.bundle), [props.bundle]);
  const [filterMode, setFilterMode] = React.useState<SlotFilterMode>('all');
  const [selectedGate, setSelectedGate] = React.useState<string>('');
  const [expandedPlugins, setExpandedPlugins] = React.useState<ReadonlySet<string>>(() => new Set());

  const budgetPct = model.skeletonBudget > 0
    ? Math.min(100, Math.round((model.skeletonPureTotal / model.skeletonBudget) * 100))
    : 0;
  const remainingLines = Math.max(0, model.skeletonBudget - model.skeletonPureTotal);

  const toggleExpandPlugin = (pluginName: string): void => {
    setExpandedPlugins((prev) => {
      const next = new Set(prev);
      if (next.has(pluginName)) {
        next.delete(pluginName);
      } else {
        next.add(pluginName);
      }
      return next;
    });
  };

  const matchPluginFilter = (plugin: PluginSlotCardModel): boolean => {
    if (selectedGate.length > 0 && !plugin.gates.includes(selectedGate)) return false;
    if (filterMode === 'gated') return plugin.gates.length > 0;
    if (filterMode === 'on_chain') return plugin.bootMatches.length + plugin.turnMatches.length > 0;

    return true;
  };

  return (
    <div className="sd-arch-board" aria-label="核心底座与插件插槽总览板">
      {/* 1. 核心底座卡片（4 文件纯总线） */}
      <section className="sd-panel sd-core-bus-panel">
        <div className="sd-board-head">
          <div>
            <h2>核心底座总览（4 文件纯总线 · 零业务侵入）</h2>
            <p>
              JimuBots 主线骨架仅由 4 个核心文件构成纯事件与服务总线，所有业务能力与安全闸门全部通过 Cordis 插件插槽可插拔挂载。
            </p>
          </div>
          <div className="sd-budget-box">
            <div className="sd-budget-top">
              <span className="sd-budget-label">四件套纯代码预算</span>
              <strong className="sd-budget-val sd-mono">
                {String(model.skeletonPureTotal)} / {String(model.skeletonBudget)} 行
              </strong>
            </div>
            <div className="sd-budget-bar" role="progressbar" aria-valuenow={budgetPct} aria-valuemin={0} aria-valuemax={100}>
              <div className="sd-budget-bar-fill" style={{ width: `${String(budgetPct)}%` }} />
            </div>
            <div className="sd-budget-sub">
              剩余安全余量 {String(remainingLines)} 行 · 含注释共 {String(model.skeletonRawTotal)} 行 · 红线锁定零改动
            </div>
          </div>
        </div>

        <div className="sd-skeleton-grid">
          {model.skeletonFiles.map((item) => (
            <div key={item.file} className="sd-skeleton-card">
              <div className="sd-skeleton-card-top">
                <strong className="sd-mono">{item.shortName}</strong>
                <span className="sd-skeleton-lines sd-mono">
                  纯代码 {String(item.pureLines)} 行 / 总计 {String(item.rawLines)} 行
                </span>
              </div>
              <div className="sd-skeleton-role">{item.roleTitle}</div>
              <div className="sd-skeleton-desc">{item.roleSummary}</div>
              <div className="sd-skeleton-path sd-mono">{item.file}</div>
            </div>
          ))}
        </div>

        <div className="sd-gate-strip">
          <div className="sd-gate-strip-head">
            <strong>4 大串行核心关口（ctx.serial，点击关口可筛选下方挂载插件）</strong>
            {selectedGate.length > 0 && (
              <button
                type="button"
                className="sd-btn sd-btn-mini"
                onClick={() => setSelectedGate('')}
              >
                ✕ 清除关口筛选（{selectedGate}）
              </button>
            )}
          </div>
          <div className="sd-gate-flow">
            {model.coreGates.map((gate) => {
              const isSelected = selectedGate === gate.eventName;
              const isSecuritySlot = gate.eventName === 'session/before-tool';
              return (
                <button
                  key={gate.eventName}
                  type="button"
                  className={
                    isSelected
                      ? 'sd-gate-chip is-selected'
                      : isSecuritySlot
                        ? 'sd-gate-chip is-security-slot'
                        : 'sd-gate-chip'
                  }
                  aria-pressed={isSelected}
                  onClick={() => setSelectedGate((cur) => (cur === gate.eventName ? '' : gate.eventName))}
                >
                  <div className="sd-gate-chip-top">
                    <span className="sd-gate-order">{gate.orderLabel} · {gate.title}</span>
                    <span className="sd-gate-count sd-mono">
                      {String(gate.attachedPlugins.length)} 插件
                    </span>
                  </div>
                  <code className="sd-gate-name sd-mono">{gate.eventName}</code>
                  <span className="sd-gate-detail">{gate.detail}</span>
                  {gate.highlightNote.length > 0 && (
                    <span className="sd-gate-highlight">{gate.highlightNote}</span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="sd-broadcast-note">
            <span>会话生命周期广播（ctx.emit，不可拦截）：</span>
            {model.coreBroadcasts.map((ev) => (
              <code key={ev} className="sd-pill sd-pill-event sd-mono">
                {ev}
              </code>
            ))}
            <span className="sd-broadcast-hint">
              （含单轮消息入历史与每轮收口终态 done / failed / stopped）
            </span>
          </div>
        </div>
      </section>

      {/* 2. 插件插槽分组矩阵（3 组总览） */}
      <section className="sd-panel sd-slot-matrix-panel">
        <div className="sd-board-head">
          <div>
            <h2>插件插槽分组矩阵（{String(model.totalPluginCount)} 个生产插件 · 3 大职责分组）</h2>
            <p>
              {model.hasRuntimeObservation
                ? `本次运行已观测加载 ${String(model.loadedPluginCount)} / ${String(model.totalPluginCount)} 个插件；`
                : '当前展示构建期全量静态插件契约快照；'}
              点击任意卡片可原地展开该插件在调用链中的真实节点，或一键跳转至启动/对话链路筛选。
            </p>
          </div>
          <div className="sd-filter-pills" role="group" aria-label="插件卡片筛选">
            <button
              type="button"
              className={filterMode === 'all' ? 'sd-btn sd-btn-primary' : 'sd-btn'}
              onClick={() => setFilterMode('all')}
            >
              全部插件 ({String(model.totalPluginCount)})
            </button>
            <button
              type="button"
              className={filterMode === 'gated' ? 'sd-btn sd-btn-primary' : 'sd-btn'}
              onClick={() => setFilterMode('gated')}
            >
              仅看挂载关口
            </button>
            <button
              type="button"
              className={filterMode === 'on_chain' ? 'sd-btn sd-btn-primary' : 'sd-btn'}
              onClick={() => setFilterMode('on_chain')}
            >
              仅看链上命中
            </button>
          </div>
        </div>

        <div className="sd-slot-groups">
          {model.groups.map((group) => {
            const visiblePlugins = group.plugins.filter(matchPluginFilter);
            return (
              <div key={group.key} className={`sd-slot-group sd-slot-group--${group.key}`}>
                <div className="sd-slot-group-head">
                  <div className="sd-slot-group-title-row">
                    <h3>{group.title}</h3>
                    <span className="sd-slot-group-count sd-mono">
                      显示 {String(visiblePlugins.length)} / {String(group.plugins.length)}
                    </span>
                  </div>
                  <p className="sd-slot-group-sub">{group.subtitle}</p>
                </div>

                {visiblePlugins.length === 0 ? (
                  <div className="sd-slot-group-empty">
                    当前筛选条件下该分组暂无匹配插件，点击「全部插件」或清除关口筛选可恢复全量视图。
                  </div>
                ) : (
                  <div className="sd-slot-grid">
                    {visiblePlugins.map((plugin) => (
                      <PluginSlotCard
                        key={plugin.name}
                        plugin={plugin}
                        isExpanded={expandedPlugins.has(plugin.name)}
                        activeGateFilter={selectedGate}
                        onToggleExpand={toggleExpandPlugin}
                        onInspectPluginInChain={props.onInspectPluginInChain}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
