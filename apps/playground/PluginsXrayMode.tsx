/**
 * Playground 插件 X 光透视面板（PluginsXrayMode.tsx）：
 * 实时请求 GET ../api/playground/plugins-xray，以分层 DAG 拓扑与详情检视面板直观呈现：
 * - 已挂载插件、分层依赖关系（强依赖 vs 可选协同）、服务就绪态；
 * - 注册路由明细与数量、注册工具清单与数量、模型与供应商脱敏健康快照。
 */
import * as React from 'react';
import * as playgroundDataMod from './PlaygroundData.ts';

/** 单条路由条目。 */
interface XrayRouteItem {
  readonly method: string;
  readonly path: string;
}

/** 单个 Cordis 服务状态。 */
interface XrayServiceState {
  readonly name: string;
  readonly ready: boolean;
}

/** 单个插件节点快照。 */
interface XrayPluginNode {
  readonly name: string;
  readonly layer: number;
  readonly layerLabel: string;
  readonly summary: string;
  readonly state: 'ok' | 'failed';
  readonly error: string;
  readonly provides: readonly XrayServiceState[];
  readonly dependsOn: readonly string[];
  readonly optionalDependsOn: readonly string[];
  readonly routeCount: number;
  readonly routes: readonly XrayRouteItem[];
  readonly toolCount: number;
  readonly tools: readonly string[];
}

/** 依赖有向边。 */
interface XrayDagEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: 'required' | 'optional';
}

/** 模型健康条目摘要。 */
interface XrayModelHealthItem {
  readonly model: string;
  readonly state: 'healthy' | 'cooldown';
  readonly totalCalls: number;
  readonly failureCount: number;
  readonly totalTokens: number;
}

/** X 光全景响应载荷。 */
interface PluginsXrayResponse {
  readonly ok: boolean;
  readonly generatedAt: number;
  readonly summary: {
    readonly pluginCount: number;
    readonly okCount: number;
    readonly failedCount: number;
    readonly routeCount: number;
    readonly toolCount: number;
    readonly activeSessionCount: number;
  };
  readonly nodes: readonly XrayPluginNode[];
  readonly edges: readonly XrayDagEdge[];
  readonly unattributedRoutes: readonly XrayRouteItem[];
  readonly unattributedTools: readonly string[];
  readonly modelHealth: {
    readonly totalModels: number;
    readonly activeCooldownCount: number;
    readonly models: readonly XrayModelHealthItem[];
  } | null;
  readonly providers: readonly Record<string, unknown>[];
}

/** 组件入参。 */
export interface PluginsXrayModeProps {
  readonly activeTheme: 'dark' | 'light';
}

/**
 * 按架构分层分组插件节点，便于自顶向下展示拓扑结构。
 * @param nodes 全量插件节点数组。
 * @returns 分层列表。
 */
function groupNodesByLayer(
  nodes: readonly XrayPluginNode[],
): Array<{ readonly layer: number; readonly label: string; readonly items: readonly XrayPluginNode[] }> {
  const bucketMap = new Map<number, { label: string; items: XrayPluginNode[] }>();
  for (const node of nodes) {
    let bucket = bucketMap.get(node.layer);
    if (bucket === undefined) {
      bucket = { label: node.layerLabel, items: [] };
      bucketMap.set(node.layer, bucket);
    }
    bucket.items.push(node);
  }
  return [...bucketMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([layer, data]) => ({ layer, label: data.label, items: data.items }));
}

/**
 * 计算与当前选中插件存在直接上下游依赖关系的集合，用于拓扑高亮。
 * @param selectedName 当前选中插件名。
 * @param edges 全量有向边列表。
 * @returns 上游依赖集合与下游消费方集合。
 */
function getRelatedPluginSets(
  selectedName: string | null,
  edges: readonly XrayDagEdge[],
): { readonly upstream: ReadonlySet<string>; readonly downstream: ReadonlySet<string> } {
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  if (selectedName === null) return { upstream, downstream };

  for (const edge of edges) {
    if (edge.to === selectedName) upstream.add(edge.from);
    if (edge.from === selectedName) downstream.add(edge.to);
  }
  return { upstream, downstream };
}

/**
 * 插件 X 光透视主面板组件。
 * @param props 主题配置入参。
 * @returns JSX 视图。
 */
export function PluginsXrayMode(props: PluginsXrayModeProps): React.JSX.Element {
  const [snapshot, setSnapshot] = React.useState<PluginsXrayResponse | null>(null);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [errorText, setErrorText] = React.useState<string | null>(null);
  const [authToken, setAuthToken] = React.useState<string>(() => playgroundDataMod.loadSavedWebToken());
  const [selectedPluginName, setSelectedPluginName] = React.useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = React.useState<'plugin' | 'global'>('plugin');

  const fetchSnapshot = React.useCallback(async (): Promise<void> => {
    setLoading(true);
    setErrorText(null);
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      const cleanToken = authToken.trim();
      if (cleanToken.length > 0) {
        headers.authorization = `Bearer ${cleanToken}`;
      }
      const res = await fetch('../api/playground/plugins-xray', { headers });
      const data = (await res.json()) as Partial<PluginsXrayResponse> & { readonly error?: string };
      if (!res.ok || data.ok !== true || !Array.isArray(data.nodes)) {
        setErrorText(data.error ?? `请求失败（HTTP ${String(res.status)}）`);
        setLoading(false);
        return;
      }
      const typed = data as PluginsXrayResponse;
      setSnapshot(typed);
      setSelectedPluginName((prevSelected) => {
        if (prevSelected !== null && typed.nodes.some((n) => n.name === prevSelected)) {
          return prevSelected;
        }
        return typed.nodes[0]?.name ?? null;
      });
    } catch (err: unknown) {
      let detail = String(err);
      if (err instanceof Error) detail = err.message;
      setErrorText(`无法连接运行时诊断接口：${detail}`);
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  React.useEffect(() => {
    void fetchSnapshot();
  }, [fetchSnapshot]);

  const nodes = snapshot?.nodes ?? [];
  const edges = snapshot?.edges ?? [];
  const layerGroups = React.useMemo(() => groupNodesByLayer(nodes), [nodes]);
  const relatedSets = React.useMemo(
    () => getRelatedPluginSets(selectedPluginName, edges),
    [selectedPluginName, edges],
  );
  const selectedNode = nodes.find((n) => n.name === selectedPluginName) ?? nodes[0] ?? null;
  const downstreamList = edges
    .filter((edge) => selectedNode !== null && edge.from === selectedNode.name)
    .map((edge) => edge.to);

  return (
    <div className={`pg-xray-layout theme-${props.activeTheme}`}>
      {/* 左侧/主区：工具条 + 统计摘要 + 分层拓扑 DAG 网格 */}
      <section className="pg-xray-main" aria-label="插件运行态 X 光拓扑">
        <div className="pg-xray-toolbar">
          <div className="pg-xray-title-group">
            <h2 className="pg-xray-heading">插件运行态 X 光透视</h2>
            <span className="pg-xray-subhint">DAG 拓扑 · 路由与工具归属 · 脱敏健康态</span>
          </div>

          <div className="pg-xray-controls">
            <input
              type="password"
              className="pg-xray-token-input"
              placeholder="可选远程访问令牌 (Bearer)"
              aria-label="可选访问令牌"
              value={authToken}
              onChange={(ev) => setAuthToken(ev.target.value)}
            />
            <button
              type="button"
              className="pg-btn pg-btn-primary"
              disabled={loading}
              onClick={() => void fetchSnapshot()}
            >
              {loading ? '扫描中…' : '🔄 刷新快照'}
            </button>
          </div>
        </div>

        {snapshot !== null && (
          <div className="pg-xray-kpi-strip">
            <div className="pg-kpi-card">
              <span className="pg-kpi-label">已挂载插件</span>
              <strong className="pg-kpi-value">{snapshot.summary.pluginCount}</strong>
            </div>
            <div className="pg-kpi-card is-success">
              <span className="pg-kpi-label">健康插件</span>
              <strong className="pg-kpi-value">{snapshot.summary.okCount}</strong>
            </div>
            <div className={`pg-kpi-card ${snapshot.summary.failedCount > 0 ? 'is-danger' : ''}`}>
              <span className="pg-kpi-label">异常插件</span>
              <strong className="pg-kpi-value">{snapshot.summary.failedCount}</strong>
            </div>
            <div className="pg-kpi-card">
              <span className="pg-kpi-label">已注册路由</span>
              <strong className="pg-kpi-value">{snapshot.summary.routeCount}</strong>
            </div>
            <div className="pg-kpi-card">
              <span className="pg-kpi-label">已注册工具</span>
              <strong className="pg-kpi-value">{snapshot.summary.toolCount}</strong>
            </div>
            <div className="pg-kpi-card">
              <span className="pg-kpi-label">内存活跃会话</span>
              <strong className="pg-kpi-value">{snapshot.summary.activeSessionCount}</strong>
            </div>
          </div>
        )}

        {errorText !== null && (
          <div className="pg-xray-alert" role="alert">
            <strong>诊断快照加载受限：</strong>
            <span>{errorText}</span>
            <span className="pg-xray-alert-hint">
              若在远程环境访问，请在右上角输入有效访问令牌后点击刷新。
            </span>
          </div>
        )}

        <div className="pg-xray-layers-scroll">
          {!loading && nodes.length === 0 && errorText === null && (
            <div className="pg-output-empty">暂无已挂载插件记录。</div>
          )}

          {layerGroups.map((group) => (
            <div key={group.layer} className="pg-xray-layer-row">
              <div className="pg-xray-layer-tag">{group.label}</div>
              <div className="pg-xray-node-grid">
                {group.items.map((node) => {
                  const isSelected = selectedNode?.name === node.name;
                  const isUpstream = relatedSets.upstream.has(node.name);
                  const isDownstream = relatedSets.downstream.has(node.name);
                  let cardClass = 'pg-xray-node-card';
                  if (isSelected) cardClass += ' is-selected';
                  if (isUpstream) cardClass += ' is-upstream';
                  if (isDownstream) cardClass += ' is-downstream';
                  if (node.state === 'failed') cardClass += ' is-failed';

                  return (
                    <button
                      key={node.name}
                      type="button"
                      className={cardClass}
                      onClick={() => {
                        setSelectedPluginName(node.name);
                        setInspectorTab('plugin');
                      }}
                    >
                      <div className="pg-xray-node-top">
                        <span className="pg-xray-node-name">{node.name}</span>
                        <span className={`pg-xray-state-dot ${node.state === 'ok' ? 'is-ok' : 'is-failed'}`}>
                          {node.state === 'ok' ? '正常' : '异常'}
                        </span>
                      </div>
                      <p className="pg-xray-node-summary">{node.summary}</p>
                      <div className="pg-xray-node-metrics">
                        <span className="pg-metric-pill">路由 {node.routeCount}</span>
                        <span className="pg-metric-pill">工具 {node.toolCount}</span>
                        <span className="pg-metric-pill">依赖 {node.dependsOn.length}</span>
                      </div>
                      {(isUpstream || isDownstream) && (
                        <div className="pg-xray-relation-tag">
                          {isUpstream ? '↑ 被当前插件依赖' : '↓ 依赖当前插件'}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 右侧详情检视面板 */}
      <aside className="pg-xray-inspector" aria-label="插件详细透视面板">
        <div className="pg-xray-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={inspectorTab === 'plugin'}
            className={`pg-inspector-tab ${inspectorTab === 'plugin' ? 'is-active' : ''}`}
            onClick={() => setInspectorTab('plugin')}
          >
            节点详情
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inspectorTab === 'global'}
            className={`pg-inspector-tab ${inspectorTab === 'global' ? 'is-active' : ''}`}
            onClick={() => setInspectorTab('global')}
          >
            全局路由与模型健康
          </button>
        </div>

        <div className="pg-xray-inspector-body">
          {inspectorTab === 'plugin' && selectedNode === null && (
            <div className="pg-output-empty">请在左侧选择任意插件节点查看详情。</div>
          )}

          {inspectorTab === 'plugin' && selectedNode !== null && (
            <div className="pg-xray-detail-stack">
              <div className="pg-xray-detail-head">
                <div>
                  <span className="pg-chapter-pill">{selectedNode.layerLabel}</span>
                  <h3 className="pg-xray-detail-title">{selectedNode.name}</h3>
                </div>
                <span className={`pg-xray-state-pill ${selectedNode.state === 'ok' ? 'is-ok' : 'is-failed'}`}>
                  {selectedNode.state.toUpperCase()}
                </span>
              </div>
              <p className="pg-xray-detail-desc">{selectedNode.summary}</p>

              {selectedNode.error.length > 0 && (
                <div className="pg-xray-alert">{selectedNode.error}</div>
              )}

              <div className="pg-xray-section">
                <h4>提供服务状态 ({selectedNode.provides.length})</h4>
                <div className="pg-chip-wrap">
                  {selectedNode.provides.length === 0 && <span className="pg-muted-text">无独立服务导出</span>}
                  {selectedNode.provides.map((svc) => (
                    <span key={svc.name} className={`pg-status-chip ${svc.ready ? 'is-ok' : 'is-muted'}`}>
                      {svc.ready ? '●' : '○'} {svc.name}
                    </span>
                  ))}
                </div>
              </div>

              <div className="pg-xray-section">
                <h4>拓扑依赖关系</h4>
                <div className="pg-dep-group">
                  <div className="pg-dep-row">
                    <span className="pg-dep-label">强依赖：</span>
                    <span>
                      {selectedNode.dependsOn.length > 0 ? selectedNode.dependsOn.join(', ') : '无'}
                    </span>
                  </div>
                  <div className="pg-dep-row">
                    <span className="pg-dep-label">可选协同：</span>
                    <span>
                      {selectedNode.optionalDependsOn.length > 0
                        ? selectedNode.optionalDependsOn.join(', ')
                        : '无'}
                    </span>
                  </div>
                  <div className="pg-dep-row">
                    <span className="pg-dep-label">下游消费：</span>
                    <span>{downstreamList.length > 0 ? downstreamList.join(', ') : '无'}</span>
                  </div>
                </div>
              </div>

              <div className="pg-xray-section">
                <h4>注册工具 ({selectedNode.toolCount})</h4>
                <div className="pg-chip-wrap">
                  {selectedNode.tools.length === 0 && <span className="pg-muted-text">无注册工具</span>}
                  {selectedNode.tools.map((toolName) => (
                    <code key={toolName} className="pg-code-chip">
                      {toolName}
                    </code>
                  ))}
                </div>
              </div>

              <div className="pg-xray-section">
                <h4>归属路由 ({selectedNode.routeCount})</h4>
                <div className="pg-route-list">
                  {selectedNode.routes.length === 0 && <span className="pg-muted-text">无 HTTP 路由</span>}
                  {selectedNode.routes.map((route) => (
                    <div key={`${route.method}-${route.path}`} className="pg-route-row">
                      <span className="pg-method-badge">{route.method}</span>
                      <code className="pg-route-path">{route.path}</code>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {inspectorTab === 'global' && snapshot !== null && (
            <div className="pg-xray-detail-stack">
              <div className="pg-xray-section">
                <h4>模型供应商状态（凭据已脱敏）({snapshot.providers.length})</h4>
                {snapshot.providers.length === 0 && <span className="pg-muted-text">当前未配置外部模型供应商</span>}
                <div className="pg-route-list">
                  {snapshot.providers.map((provider, idx) => (
                    <div key={String(provider.id ?? idx)} className="pg-provider-row">
                      <div className="pg-provider-head">
                        <strong>{String(provider.id ?? 'unknown')}</strong>
                        <span className={`pg-xray-state-dot ${provider.state === 'ok' ? 'is-ok' : 'is-failed'}`}>
                          {String(provider.state ?? 'unknown')}
                        </span>
                      </div>
                      <div className="pg-provider-meta">
                        协议: {String(provider.api ?? '-')} · 密钥: {String(provider.api_key ?? '***')}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="pg-xray-section">
                <h4>模型熔断与用量快照</h4>
                {snapshot.modelHealth === null && <span className="pg-muted-text">模型调度服务未挂载</span>}
                {snapshot.modelHealth !== null && snapshot.modelHealth.models.length === 0 && (
                  <span className="pg-muted-text">暂无模型调用记录</span>
                )}
                {snapshot.modelHealth !== null && snapshot.modelHealth.models.length > 0 && (
                  <div className="pg-route-list">
                    {snapshot.modelHealth.models.map((item) => (
                      <div key={item.model} className="pg-provider-row">
                        <div className="pg-provider-head">
                          <code>{item.model}</code>
                          <span className={`pg-xray-state-dot ${item.state === 'healthy' ? 'is-ok' : 'is-failed'}`}>
                            {item.state}
                          </span>
                        </div>
                        <div className="pg-provider-meta">
                          调用 {item.totalCalls} · 失败 {item.failureCount} · Tokens {item.totalTokens}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="pg-xray-section">
                <h4>底座与自定义路由 ({snapshot.unattributedRoutes.length})</h4>
                <div className="pg-route-list">
                  {snapshot.unattributedRoutes.map((route) => (
                    <div key={`${route.method}-${route.path}`} className="pg-route-row">
                      <span className="pg-method-badge">{route.method}</span>
                      <code className="pg-route-path">{route.path}</code>
                    </div>
                  ))}
                </div>
              </div>

              {snapshot.unattributedTools.length > 0 && (
                <div className="pg-xray-section">
                  <h4>扩展/自定义工具 ({snapshot.unattributedTools.length})</h4>
                  <div className="pg-chip-wrap">
                    {snapshot.unattributedTools.map((toolName) => (
                      <code key={toolName} className="pg-code-chip">
                        {toolName}
                      </code>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
