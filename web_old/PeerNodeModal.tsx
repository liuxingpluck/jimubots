/**
 * JimuBots 「节点互联 / 添加外部渠道 Bot」交互弹窗组件：
 * 1. Spoke 模式（「添加外部渠道 Bot」）：粘贴一次性邀请链接或上传/粘贴 `.yaml`，仅追加合并外部渠道节点，
 *    完整保留本机已有模型供应商与 Bot 配置；支持实时状态徽标与独立对话消息收发；
 * 2. Hub 模式（「Hub 中控管理」，仅管理员可见）：创建好友节点、生成限时/限次邀请链接与一键复制、
 *    一键暂停/恢复/吊销开关、查看 Nginx 反向代理配置模板与审计日志摘要。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as sharedUi from '@web/SharedUi';
import * as api from './Api.ts';
import * as spokeInvite from './SpokeInvite.ts';
import type * as types from './Types.ts';

/** Spoke 导入成功事件载荷（供主控制台刷新 Bot 列表并尝试自动选中新接入渠道）。 */
export interface SpokeImportedEvent {
  readonly result: types.ImportSpokeConfigResponse;               /** 后端导入结果 */
  readonly previousStatus: types.SpokeStatusSnapshot | undefined; /** 导入前的本机连接快照 */
}

/** PeerNodeModal 组件属性。 */
export interface PeerNodeModalProps {
  readonly open: boolean;                                          /** 弹窗开关状态 */
  readonly isBossAdmin: boolean;                                   /** 当前用户是否为管理员（决定是否开放 Hub 中控标签） */
  readonly initialTab?: 'spoke' | 'hub';                           /** 打开时强制定位的初始页签（默认 spoke） */
  readonly botList?: readonly types.BotProfile[];                  /** 可选本机机器人清单（供 Hub 绑定 targetBotId） */
  readonly onImported?: (input: SpokeImportedEvent) => void;       /** 导入成功回调 */
  readonly onClose: () => void;                                    /** 关闭弹窗回调 */
}

/** 轻量级 Spoke 快速导入弹窗属性（Bot 侧栏「导入」按钮 1 步直达）。 */
export interface SpokeQuickImportModalProps {
  readonly open: boolean;                                          /** 是否打开 */
  readonly isCompactViewport: boolean;                             /** 是否手机窄屏（宽度 100%） */
  readonly onClose: () => void;                                    /** 关闭回调（关闭时清空敏感输入） */
  readonly onImported: (input: SpokeImportedEvent) => Promise<boolean> | boolean; /** 返回 true 表示主界面已自动选中并接管关闭 */
  readonly onOpenAdvanced: () => void;                             /** 跳转完整 PeerNodeModal（直连消息窗 / YAML / Hub 管理） */
}

/** 全量 8 项安全友机工具选项配置。 */
const PEER_TOOL_OPTIONS: ReadonlyArray<{ readonly label: string; readonly value: types.PeerToolName }> = [
  { label: 'list_dir（列工作区目录）', value: 'list_dir' },
  { label: 'read_file（读文件）', value: 'read_file' },
  { label: 'write_file（写文件，高危需本地策略允许）', value: 'write_file' },
  { label: 'edit_file（精确改文件，高危需本地策略允许）', value: 'edit_file' },
  { label: 'run_command（白名单非 Shell 命令，需友机本地开启）', value: 'run_command' },
  { label: 'memory_search（搜本地记忆）', value: 'memory_search' },
  { label: 'memory_save（存本地记忆）', value: 'memory_save' },
  { label: 'kb_search（搜本地知识库）', value: 'kb_search' },
];

/** 默认仅勾选只读安全 4 项工具（最小权限原则）。 */
const DEFAULT_READONLY_PEER_TOOLS: readonly types.PeerToolName[] = [
  'list_dir',
  'read_file',
  'memory_search',
  'kb_search',
];

/** 需要二次确认的写文件与命令执行高危工具集合。 */
const HIGH_RISK_PEER_TOOLS = new Set<types.PeerToolName>(['write_file', 'edit_file', 'run_command']);

/** 导入 YAML 文件最大允许体积（256 KiB）。 */
const MAX_YAML_UPLOAD_BYTES = spokeInvite.MAX_SPOKE_YAML_BYTES;

/** Spoke 导入请求超时阈值（20 秒）。 */
const SPOKE_IMPORT_TIMEOUT_MS = 20_000;

/**
 * 复制指定文本到浏览器剪贴板并提供友好提示。
 * @param text 待复制文本。
 * @param label 成功提示前缀。
 */
function copyToClipboard(text: string, label: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        void antd.message.success(`${label}已复制到剪贴板`);
      })
      .catch(() => {
        void antd.message.warning('剪贴板写入受限，请手动选择复制');
      });
    return;
  }
  void antd.message.warning('当前环境不支持一键复制，请手动选择复制');
}

/**
 * 节点互联与添加外部渠道 Bot 主弹窗组件。
 * @param props 弹窗属性。
 * @returns AntD Modal 元素。
 */
export function PeerNodeModal(props: PeerNodeModalProps): react.JSX.Element {
  const [activeTab, setActiveTab] = react.useState<'spoke' | 'hub'>('spoke');
  const [pluginAvailable, setPluginAvailable] = react.useState<boolean>(true);
  const [loading, setLoading] = react.useState<boolean>(false);

  //M Spoke（添加外部渠道 Bot）状态
  const [spokeStatus, setSpokeStatus] = react.useState<types.SpokeStatusSnapshot | undefined>(undefined);
  const [spokeMessages, setSpokeMessages] = react.useState<readonly types.SpokeMessageEntry[]>([]);
  const [inviteUrlInput, setInviteUrlInput] = react.useState<string>('');
  const [yamlInput, setYamlInput] = react.useState<string>('');
  const [importing, setImporting] = react.useState<boolean>(false);
  const [spokeDraftText, setSpokeDraftText] = react.useState<string>('');
  const [sendingSpokeMsg, setSendingSpokeMsg] = react.useState<boolean>(false);

  //M Hub（中控管理）状态
  const [hubNodes, setHubNodes] = react.useState<readonly types.PeerNodeSummary[]>([]);
  const [hubInvites, setHubInvites] = react.useState<readonly types.PeerInviteRecord[]>([]);
  const [newNodeId, setNewNodeId] = react.useState<string>('');
  const [newDisplayName, setNewDisplayName] = react.useState<string>('');
  const [newWorkerId, setNewWorkerId] = react.useState<string>('');
  const [newTargetBotId, setNewTargetBotId] = react.useState<string>('');
  const [newAllowedTools, setNewAllowedTools] = react.useState<types.PeerToolName[]>([...DEFAULT_READONLY_PEER_TOOLS]);
  const [creatingNode, setCreatingNode] = react.useState<boolean>(false);

  const [inviteNodeId, setInviteNodeId] = react.useState<string>('');
  const [inviteTargetBotId, setInviteTargetBotId] = react.useState<string>('');
  const [publicBaseUrl, setPublicBaseUrl] = react.useState<string>('https://hub.example.com');
  const [inviteTtlHours, setInviteTtlHours] = react.useState<number>(24);
  const [inviteMaxUses, setInviteMaxUses] = react.useState<number>(1);
  const [creatingInvite, setCreatingInvite] = react.useState<boolean>(false);
  const [latestInviteDisplay, setLatestInviteDisplay] = react.useState<string>('');
  const [inviteMasked, setInviteMasked] = react.useState<boolean>(false);

  const [nginxVisible, setNginxVisible] = react.useState<boolean>(false);
  const [nginxSnippet, setNginxSnippet] = react.useState<string>('');
  const [auditSnapshot, setAuditSnapshot] = react.useState<types.PeerNodeAuditSnapshot | undefined>(undefined);
  const [loadingAudit, setLoadingAudit] = react.useState<boolean>(false);
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);
  const initializedBaseUrlRef = react.useRef<boolean>(false);
  const refreshSeqRef = react.useRef<number>(0);
  const latestInviteRawRef = react.useRef<string>('');
  const maskTimerRef = react.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** 清理自动脱敏定时器并清空内存态敏感邀请链接。 */
  const clearInviteDisplayState = react.useCallback((): void => {
    if (maskTimerRef.current !== undefined) {
      clearTimeout(maskTimerRef.current);
      maskTimerRef.current = undefined;
    }
    latestInviteRawRef.current = '';
    setLatestInviteDisplay('');
    setInviteMasked(false);
  }, []);

  /** 拉取 Spoke 与 Hub 最新状态快照（附请求序号防并发乱序覆盖）。 */
  const refreshAll = react.useCallback(async (): Promise<void> => {
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    setLoading(true);
    try {
      const statusRes = await api.fetchPeerSpokeStatus();
      if (seq !== refreshSeqRef.current) return;

      setPluginAvailable(statusRes.available);
      if (!statusRes.available) return;

      setSpokeStatus(statusRes.status);
      const msgsRes = await api.fetchPeerSpokeMessages(60);
      if (seq !== refreshSeqRef.current) return;

      if (msgsRes.available) {
        setSpokeMessages(msgsRes.messages);
      }

      if (props.isBossAdmin) {
        const nodesRes = await api.fetchPeerNodes();
        if (seq !== refreshSeqRef.current) return;

        if (nodesRes.available) {
          setHubNodes(nodesRes.nodes);
          setInviteNodeId((prev) => {
            if (prev.length > 0) return prev;
            if (nodesRes.nodes[0] !== undefined) return nodesRes.nodes[0].nodeId;

            return '';
          });
          const invites = await api.fetchPeerInvites();
          if (seq !== refreshSeqRef.current) return;

          setHubInvites(invites);
        }
      }
    } catch (err: unknown) {
      if (seq === refreshSeqRef.current) {
        void antd.message.error(`加载节点互联状态失败：${sharedUi.getReadableError(err)}`);
      }
    } finally {
      if (seq === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, [props.isBossAdmin]);

  react.useEffect(() => {
    if (!props.open) {
      clearInviteDisplayState();
      setInviteUrlInput('');
      setYamlInput('');
      return;
    }

    let nextTab: 'spoke' | 'hub' = props.initialTab ?? 'spoke';
    if (nextTab === 'hub' && !props.isBossAdmin) {
      nextTab = 'spoke';
    }
    setActiveTab(nextTab);

    if (!initializedBaseUrlRef.current) {
      initializedBaseUrlRef.current = true;
      if (typeof window !== 'undefined' && window.location?.origin?.startsWith('http')) {
        setPublicBaseUrl(window.location.origin);
      }
    }
    void refreshAll();
  }, [props.open, props.initialTab, props.isBossAdmin, refreshAll, clearInviteDisplayState]);

  /** 读取本地选择的 `.yaml` 配置文件并填入文本区（限制 ≤ 256 KiB）。 */
  const handleYamlFilePicked = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const file = ev.target.files?.[0];
    if (file === undefined) return;

    if (file.size > MAX_YAML_UPLOAD_BYTES) {
      void antd.message.error('YAML 文件体积超出 256 KiB 安全上限');
      ev.target.value = '';
      return;
    }

    void file
      .text()
      .then((content) => {
        setYamlInput(content);
        void antd.message.success(`已载入文件：${file.name}`);
      })
      .catch(() => {
        void antd.message.error('读取 YAML 文件失败');
      });
    ev.target.value = '';
  };

  /** 执行一键导入并连接外部渠道 Bot。 */
  const handleImportSpoke = async (): Promise<void> => {
    const cleanUrl = inviteUrlInput.trim();
    const cleanYaml = yamlInput.trim();
    if (cleanUrl.length === 0 && cleanYaml.length === 0) {
      void antd.message.warning('请输入邀请链接或粘贴 YAML 配置文本');
      return;
    }

    setImporting(true);
    const prevStatusSnapshot = spokeStatus;
    const controller = new AbortController();
    const timeoutTimer = window.setTimeout(() => controller.abort(), SPOKE_IMPORT_TIMEOUT_MS);
    try {
      let inviteUrlArg: string | undefined;
      if (cleanUrl.length > 0) {
        inviteUrlArg = cleanUrl;
      }
      let yamlTextArg: string | undefined;
      if (cleanYaml.length > 0) {
        yamlTextArg = cleanYaml;
      }
      const res = await api.importPeerSpokeConfig({
        inviteUrl: inviteUrlArg,
        yamlText: yamlTextArg,
        signal: controller.signal,
      });
      if (res.status !== undefined) {
        setSpokeStatus(res.status);
      }
      setInviteUrlInput('');
      setYamlInput('');
      void antd.message.success(`已添加外部渠道节点 ${res.nodeId}，原配置已备份且未改动供应商`);
      props.onImported?.({ result: res, previousStatus: prevStatusSnapshot });
      await refreshAll();
    } catch (err: unknown) {
      const classified = spokeInvite.classifySpokeImportError({ error: err });
      void antd.message.error(`导入失败：${classified.userText}`);
    } finally {
      window.clearTimeout(timeoutTimer);
      setImporting(false);
    }
  };

  /** 从 Spoke 端发送一条对话消息给远端 Hub。 */
  const handleSendSpokeMessage = async (): Promise<void> => {
    const text = spokeDraftText.trim();
    if (text.length === 0) return;

    setSendingSpokeMsg(true);
    try {
      const res = await api.sendPeerSpokeMessage(text);
      setSpokeDraftText('');
      setSpokeMessages((prev) => [...prev, res.message]);
      if (!res.sentOverWs) {
        void antd.message.info('当前处于离线重连中，消息已暂存并在连接恢复后自动发出');
      }
    } catch (err: unknown) {
      void antd.message.error(`发送失败：${sharedUi.getReadableError(err)}`);
    } finally {
      setSendingSpokeMsg(false);
    }
  };

  /** 执行创建新友机节点的实际请求。 */
  const submitCreateNode = async (cleanId: string): Promise<void> => {
    setCreatingNode(true);
    try {
      const cleanTargetBot = newTargetBotId.trim();
      const matchedTargetBot = (props.botList ?? []).find((b) => b.id === cleanTargetBot);
      const created = await api.createPeerNode({
        nodeId: cleanId,
        displayName: newDisplayName.trim() || undefined,
        workerId: newWorkerId.trim() || undefined,
        targetBotId: cleanTargetBot || undefined,
        targetBotName: matchedTargetBot?.name,
        allowedTools: newAllowedTools,
      });
      setNewNodeId('');
      setNewDisplayName('');
      setNewWorkerId('');
      setInviteNodeId(created.nodeId);
      void antd.message.success(`已创建友机节点 ${created.nodeId}（绑定 Worker：${created.workerId}）`);
      await refreshAll();
    } catch (err: unknown) {
      void antd.message.error(`创建失败：${sharedUi.getReadableError(err)}`);
    } finally {
      setCreatingNode(false);
    }
  };

  /** 在 Hub 端创建新友机节点（勾选写文件或命令执行权限时要求二次安全确认）。 */
  const handleCreateNode = async (): Promise<void> => {
    const cleanId = newNodeId.trim();
    if (cleanId.length === 0) {
      void antd.message.warning('请填写友机节点 ID（例如 friend-alpha）');
      return;
    }

    const riskyTools = newAllowedTools.filter((tool) => HIGH_RISK_PEER_TOOLS.has(tool));
    if (riskyTools.length > 0) {
      const riskyMsg = [
        `即将为节点 ${cleanId} 申请 ${riskyTools.join(', ')} 权限。`,
        '实际生效仍受友机本地 peer_node_local_policy 交集约束，请确认目标 Worker 可信。',
      ].join('');
      antd.Modal.confirm({
        title: '确认授权高危写入 / 命令工具？',
        content: riskyMsg,
        okText: '确认创建',
        cancelText: '取消',
        onOk: () => submitCreateNode(cleanId),
      });
      return;
    }

    await submitCreateNode(cleanId);
  };

  /** 切换 Hub 端节点启停或吊销状态。 */
  const handleChangeNodeStatus = async (nodeId: string, status: types.PeerNodeStatus): Promise<void> => {
    try {
      await api.updatePeerNodeStatus({ nodeId, status });
      void antd.message.success(`节点 ${nodeId} 状态已切换为 ${status}`);
      await refreshAll();
    } catch (err: unknown) {
      void antd.message.error(`切换状态失败：${sharedUi.getReadableError(err)}`);
    }
  };

  /** 为选定节点签发限时限次邀请链接，展示后自动或复制时脱敏邀请码。 */
  const handleGenerateInvite = async (): Promise<void> => {
    if (inviteNodeId.trim().length === 0) {
      void antd.message.warning('请先创建并选择目标友机节点');
      return;
    }

    setCreatingInvite(true);
    try {
      const cleanInvTargetBot = inviteTargetBotId.trim();
      const matchedInvBot = (props.botList ?? []).find((b) => b.id === cleanInvTargetBot);
      const invite = await api.createPeerInvite({
        nodeId: inviteNodeId.trim(),
        publicBaseUrl: publicBaseUrl.trim() || undefined,
        targetBotId: cleanInvTargetBot || undefined,
        targetBotName: matchedInvBot?.name,
        ttlHours: inviteTtlHours,
        maxUses: inviteMaxUses,
      });
      if (maskTimerRef.current !== undefined) {
        clearTimeout(maskTimerRef.current);
      }
      latestInviteRawRef.current = invite.inviteUrl;
      setLatestInviteDisplay(invite.inviteUrl);
      setInviteMasked(false);
      maskTimerRef.current = setTimeout(() => {
        if (latestInviteRawRef.current.length > 0) {
          setLatestInviteDisplay(spokeInvite.maskInviteUrlCode(latestInviteRawRef.current));
          setInviteMasked(true);
        }
      }, 15_000);
      void antd.message.success('已生成限时邀请链接（15 秒后或复制后将自动脱敏隐藏完整邀请码）');
      await refreshAll();
    } catch (err: unknown) {
      void antd.message.error(`生成邀请失败：${sharedUi.getReadableError(err)}`);
    } finally {
      setCreatingInvite(false);
    }
  };

  /** 复制最新邀请链接并立即在界面上脱敏完整邀请码。 */
  const handleCopyLatestInvite = (): void => {
    const rawUrl = latestInviteRawRef.current;
    if (rawUrl.length === 0) return;

    copyToClipboard(rawUrl, '邀请链接');
    if (maskTimerRef.current !== undefined) {
      clearTimeout(maskTimerRef.current);
      maskTimerRef.current = undefined;
    }
    setLatestInviteDisplay(spokeInvite.maskInviteUrlCode(rawUrl));
    setInviteMasked(true);
  };

  /** 查看 Nginx 反向代理配置模板。 */
  const handleToggleNginxSnippet = async (): Promise<void> => {
    if (nginxVisible) {
      setNginxVisible(false);
      return;
    }
    try {
      const snippet = await api.fetchPeerNginxSnippet(publicBaseUrl);
      setNginxSnippet(snippet);
      setNginxVisible(true);
    } catch (err: unknown) {
      void antd.message.error(`获取 Nginx 模板失败：${sharedUi.getReadableError(err)}`);
    }
  };

  /** 加载指定节点的远程工具调用与聊天审计快照。 */
  const handleInspectAudit = async (nodeId: string): Promise<void> => {
    setLoadingAudit(true);
    try {
      const snap = await api.fetchPeerNodeAudit(nodeId, 30);
      setAuditSnapshot(snap);
    } catch (err: unknown) {
      void antd.message.error(`读取审计失败：${sharedUi.getReadableError(err)}`);
    } finally {
      setLoadingAudit(false);
    }
  };

  let statusBadgeColor = 'default';
  let statusBadgeText = '未连接外部 Hub';
  if (spokeStatus?.configured === true) {
    statusBadgeColor = 'warning';
    statusBadgeText = '正在尝试重连 Hub…';
    if (spokeStatus.connected && spokeStatus.authenticated) {
      statusBadgeColor = 'success';
      statusBadgeText = `已连接 (${spokeStatus.nodeId})`;
    }
  }

  let inviteSelectMode: 'none' | 'all' = 'all';
  if (inviteMasked) {
    inviteSelectMode = 'none';
  }

  return (
    <antd.Modal
      open={props.open}
      title="节点互联 / 添加外部渠道 Bot"
      width={720}
      onCancel={props.onClose}
      footer={[
        <antd.Button
          key="refresh"
          icon={<antdIcons.ReloadOutlined />}
          loading={loading}
          onClick={() => void refreshAll()}
        >
          刷新状态
        </antd.Button>,
        <antd.Button key="close" type="primary" onClick={props.onClose}>
          完成
        </antd.Button>,
      ]}
    >
      {!pluginAvailable && (
        <antd.Alert
          type="warning"
          showIcon
          message="当前实例未启用 peer-node 扩展插件"
          description="请在 config.yaml 的 plugins 列表中加入 - name: peer-node，然后点击设置中的「重读或重启服务」后即可启用节点互联功能。"
        />
      )}

      {pluginAvailable && (
        <div className="jb-peer-panel">
          <antd.Segmented
            block
            value={activeTab}
            onChange={(val) => setActiveTab(val as 'spoke' | 'hub')}
            options={[
              { label: '添加外部渠道 Bot（Spoke 连接）', value: 'spoke' },
              { label: 'Hub 中控管理（主控端）', value: 'hub', disabled: !props.isBossAdmin },
            ]}
          />

          {activeTab === 'spoke' && (
            <div className="jb-peer-panel__tab">
              <antd.Alert
                type="info"
                showIcon
                message="安全合并模式：不覆盖本机供应商、已有 Bot 与本地策略"
                description={[
                  '导入远端邀请链接后，仅在本机合并 peer_node 节并完整保留已有模型供应商、',
                  'Bot、workspace_root 与 peer_node_local_policy；默认仅放行只读工具',
                  '（list_dir / read_file / memory_search / kb_search），写文件或白名单命令需友机本地显式开启。',
                ].join('')}
              />

              <div className="jb-settings-card">
                <div className="jb-settings-card__row">
                  <strong>外部渠道连接状态</strong>
                  <antd.Tag color={statusBadgeColor} style={{ marginInlineEnd: 0 }}>
                    {statusBadgeText}
                  </antd.Tag>
                </div>
                {spokeStatus?.configured === true && (
                  <>
                    <span className="jb-settings-kv">
                      节点：{spokeStatus.nodeId} | Hub：{spokeStatus.hubUrl}
                    </span>
                    <span className="jb-settings-kv">本地授权工作区目录：{spokeStatus.workspaceRoot}</span>
                    {spokeStatus.allowedTools.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {spokeStatus.allowedTools.map((toolName) => (
                          <antd.Tag key={toolName} color="blue" style={{ marginInlineEnd: 0 }}>
                            {toolName}
                          </antd.Tag>
                        ))}
                      </div>
                    )}
                    {spokeStatus.lastError.length > 0 && (
                      <span style={{ fontSize: 12, color: '#ef4444' }}>最近错误：{spokeStatus.lastError}</span>
                    )}
                  </>
                )}
              </div>

              <div className="jb-settings-card">
                <span className="jb-settings-section__title">粘贴邀请链接或导入 YAML 配置文件</span>
                <antd.Input
                  placeholder="粘贴邀请 URL（例如 https://hub.example.com/jb-cfg/...）"
                  value={inviteUrlInput}
                  onChange={(ev) => setInviteUrlInput(ev.target.value)}
                />
                <antd.Input.TextArea
                  rows={4}
                  placeholder="或者直接在此粘贴 peer_node YAML 配置文本，也可点击下方上传 .yaml 文件"
                  value={yamlInput}
                  onChange={(ev) => setYamlInput(ev.target.value)}
                />
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".yaml,.yml,text/yaml"
                  style={{ display: 'none' }}
                  onChange={handleYamlFilePicked}
                />
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <antd.Button
                    type="primary"
                    icon={<antdIcons.LinkOutlined />}
                    loading={importing}
                    onClick={() => void handleImportSpoke()}
                  >
                    导入并连接外部渠道 Bot
                  </antd.Button>
                  <antd.Button
                    icon={<antdIcons.UploadOutlined />}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    选择 .yaml 文件
                  </antd.Button>
                </div>
              </div>

              {spokeStatus?.configured === true && (
                <div className="jb-settings-card">
                  <span className="jb-settings-section__title">友机独立直连消息窗（本地留存）</span>
                  <div className="jb-peer-msg-list">
                    {spokeMessages.length === 0 && (
                      <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>
                        暂无收发消息，可在下方直接向 Hub AI 发送问候或协作需求
                      </span>
                    )}
                    {spokeMessages.map((msg) => {
                      let senderLabel = '我方发出';
                      if (msg.direction !== 'outbound') {
                        const workerTag = msg.fromWorker ?? 'Hub';
                        senderLabel = `AI 回复 (${workerTag})`;
                      }
                      return (
                        <div key={msg.id} className="jb-peer-msg-item" data-dir={msg.direction}>
                          <span className="jb-peer-msg-meta">
                            {senderLabel} · {new Date(msg.timestamp).toLocaleTimeString()}
                          </span>
                          <div className="jb-peer-msg-text">{msg.text}</div>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <antd.Input
                      placeholder="向外部 Hub AI 发送消息..."
                      value={spokeDraftText}
                      onChange={(ev) => setSpokeDraftText(ev.target.value)}
                      onPressEnter={() => void handleSendSpokeMessage()}
                    />
                    <antd.Button
                      type="primary"
                      loading={sendingSpokeMsg}
                      onClick={() => void handleSendSpokeMessage()}
                    >
                      发送
                    </antd.Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'hub' && props.isBossAdmin && (
            <div className="jb-peer-panel__tab">
              <div className="jb-settings-card">
                <span className="jb-settings-section__title">1. 创建好友节点（Hub 中控侧）</span>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <antd.Input
                    placeholder="节点 ID（如 friend_1）"
                    value={newNodeId}
                    onChange={(ev) => setNewNodeId(ev.target.value)}
                  />
                  <antd.Input
                    placeholder="展示名称（如 好友1）"
                    value={newDisplayName}
                    onChange={(ev) => setNewDisplayName(ev.target.value)}
                  />
                  <antd.Select
                    allowClear
                    placeholder="绑定目标机器人（Mode A 固定接待 Bot）"
                    value={newTargetBotId || undefined}
                    onChange={(val) => setNewTargetBotId(val ?? '')}
                    options={(props.botList ?? [])
                      .filter((bot) => bot.isRemotePeer !== true)
                      .map((bot) => ({ label: `${bot.name} (${bot.id})`, value: bot.id }))}
                  />
                  <antd.Input
                    placeholder="绑定 Worker ID（可选，留空自动推导）"
                    value={newWorkerId}
                    onChange={(ev) => setNewWorkerId(ev.target.value)}
                  />
                </div>
                <antd.Checkbox.Group
                  options={PEER_TOOL_OPTIONS as unknown as Array<{ label: string; value: string }>}
                  value={newAllowedTools}
                  onChange={(vals) => setNewAllowedTools(vals as types.PeerToolName[])}
                />
                <div>
                  <antd.Button
                    type="primary"
                    icon={<antdIcons.PlusOutlined />}
                    loading={creatingNode}
                    onClick={() => void handleCreateNode()}
                  >
                    创建友机节点
                  </antd.Button>
                </div>
              </div>

              <div className="jb-settings-card">
                <div className="jb-settings-card__row">
                  <span className="jb-settings-section__title">2. 生成限时 / 限次配置邀请链接</span>
                  <antd.Button size="small" onClick={() => void handleToggleNginxSnippet()}>
                    {nginxVisible && '收起 Nginx 反代模板'}
                    {!nginxVisible && '查看 Nginx 反代配置模板'}
                  </antd.Button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 2fr 90px 90px', gap: 8 }}>
                  <antd.Select
                    placeholder="选择节点"
                    value={inviteNodeId || undefined}
                    onChange={(val) => setInviteNodeId(val)}
                    options={hubNodes.map((n) => ({ label: n.nodeId, value: n.nodeId }))}
                  />
                  <antd.Select
                    allowClear
                    placeholder="绑定目标 Bot（可选覆盖）"
                    value={inviteTargetBotId || undefined}
                    onChange={(val) => setInviteTargetBotId(val ?? '')}
                    options={(props.botList ?? [])
                      .filter((bot) => bot.isRemotePeer !== true)
                      .map((bot) => ({ label: `${bot.name} (${bot.id})`, value: bot.id }))}
                  />
                  <antd.Input
                    placeholder="Hub 公开 HTTPS 域名（如 https://hub.example.com）"
                    value={publicBaseUrl}
                    onChange={(ev) => setPublicBaseUrl(ev.target.value)}
                  />
                  <antd.InputNumber
                    min={1}
                    max={720}
                    addonAfter="时"
                    value={inviteTtlHours}
                    onChange={(val) => setInviteTtlHours(val ?? 24)}
                  />
                  <antd.InputNumber
                    min={1}
                    max={100}
                    addonAfter="次"
                    value={inviteMaxUses}
                    onChange={(val) => setInviteMaxUses(val ?? 1)}
                  />
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  <antd.Button
                    type="primary"
                    icon={<antdIcons.QrcodeOutlined />}
                    loading={creatingInvite}
                    onClick={() => void handleGenerateInvite()}
                  >
                    生成分享邀请链接
                  </antd.Button>
                  {latestInviteDisplay.length > 0 && (
                    <antd.Button
                      icon={<antdIcons.CopyOutlined />}
                      onClick={handleCopyLatestInvite}
                    >
                      复制最新链接
                    </antd.Button>
                  )}
                </div>
                {latestInviteDisplay.length > 0 && (
                  <span className="jb-settings-kv" style={{ userSelect: inviteSelectMode }}>
                    {latestInviteDisplay}
                    {inviteMasked && ' （已脱敏隐藏完整邀请码）'}
                  </span>
                )}
                {nginxVisible && nginxSnippet.length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    <div className="jb-settings-card__row" style={{ marginBottom: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 600 }}>Nginx 反代模板（/jb-cfg/ 与 /jb-peer/）</span>
                      <antd.Button size="small" onClick={() => copyToClipboard(nginxSnippet, 'Nginx 配置')}>
                        一键复制
                      </antd.Button>
                    </div>
                    <pre className="jb-peer-audit-pre">{nginxSnippet}</pre>
                  </div>
                )}
              </div>

              <div className="jb-settings-card">
                <span className="jb-settings-section__title">
                  3. 已登记友机列表 ({String(hubNodes.length)}) · 近期邀请 ({String(hubInvites.length)})
                </span>
                {hubNodes.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>暂未登记友机节点</span>
                )}
                {hubNodes.map((node) => {
                  let nextToggle: types.PeerNodeStatus = 'paused';
                  let toggleLabel = '一键暂停';
                  if (node.status === 'paused') {
                    nextToggle = 'active';
                    toggleLabel = '恢复连接';
                  }
                  let onlineTagColor = 'default';
                  let onlineTagText = '离线';
                  if (node.online) {
                    onlineTagColor = 'success';
                    onlineTagText = '在线';
                  }
                  let statusTagColor = 'error';
                  if (node.status === 'active') {
                    statusTagColor = 'blue';
                  }
                  return (
                    <div key={node.nodeId} className="jb-settings-card">
                      <div className="jb-settings-card__row">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <strong>
                            {node.displayName} ({node.nodeId})
                          </strong>
                          <antd.Tag color={onlineTagColor} style={{ marginInlineEnd: 0 }}>
                            {onlineTagText}
                          </antd.Tag>
                          <antd.Tag color={statusTagColor} style={{ marginInlineEnd: 0 }}>
                            {node.status}
                          </antd.Tag>
                        </span>
                        <span style={{ display: 'inline-flex', gap: 6 }}>
                          {node.status !== 'revoked' && (
                            <antd.Button
                              size="small"
                              onClick={() => void handleChangeNodeStatus(node.nodeId, nextToggle)}
                            >
                              {toggleLabel}
                            </antd.Button>
                          )}
                          {node.status !== 'revoked' && (
                            <antd.Popconfirm
                              title="确认永久吊销该友机节点？"
                              description="吊销为不可逆终态，将立即清除全部凭证与队列且不可恢复。"
                              okText="确认吊销"
                              cancelText="取消"
                              okButtonProps={{ danger: true }}
                              onConfirm={() => void handleChangeNodeStatus(node.nodeId, 'revoked')}
                            >
                              <antd.Button size="small" danger>
                                永久吊销
                              </antd.Button>
                            </antd.Popconfirm>
                          )}
                          <antd.Button
                            size="small"
                            loading={loadingAudit}
                            onClick={() => void handleInspectAudit(node.nodeId)}
                          >
                            审计日志
                          </antd.Button>
                        </span>
                      </div>
                      <span className="jb-settings-kv">
                        目标 Bot: {node.targetBotName ?? node.targetBotId ?? '未绑定'} | workerId: {node.workerId} |
                        积压队列: {String(node.queuedMessages)} | 工具: {node.allowedTools.join(', ')}
                      </span>
                    </div>
                  );
                })}
              </div>

              {auditSnapshot !== undefined && (
                <div className="jb-settings-card">
                  <div className="jb-settings-card__row">
                    <span className="jb-settings-section__title">审计日志：{auditSnapshot.nodeId}</span>
                    <antd.Button size="small" onClick={() => setAuditSnapshot(undefined)}>
                      关闭预览
                    </antd.Button>
                  </div>
                  <pre className="jb-peer-audit-pre">
                    {JSON.stringify(
                      {
                        toolAudits: auditSnapshot.toolAudits.slice(-15),
                        recentChatLines: auditSnapshot.recentChatLines.slice(-15),
                      },
                      null,
                      2,
                    )}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </antd.Modal>
  );
}

/** 解析无效原因对应的用户提示查表（遵循 JM003 禁 switch）。 */
const INVALID_INPUT_HINT_MAP: Readonly<
  Record<'empty' | 'no_link' | 'bad_protocol' | 'has_credentials' | 'has_fragment' | 'too_large', string>
> = {
  empty: '请粘贴好友发来的限时邀请链接、聊天转发消息或 peer_node YAML 文本',
  no_link: '未识别到有效的 `/jb-cfg/` 邀请链接或 `peer_node:` YAML 配置',
  bad_protocol: '邀请链接仅支持 HTTPS（本机回环地址除外），请核对链接协议',
  has_credentials: '安全拦截：邀请链接不允许携带用户名或密码凭证',
  has_fragment: '邀请链接不应包含 `#` 锚点片段，请去除后重试',
  too_large: '粘贴内容超出 256 KiB 安全上限，请检查后重试',
};

/**
 * Bot 侧栏 1 步直达的轻量级 Spoke 快速导入弹窗：
 * 支持整段聊天转发自动清洗、多链接候选点选、20 秒超时取消、同 Hub 防重导提示与导入后直连结果卡。
 * @param props 快速导入弹窗属性。
 * @returns AntD Modal 元素。
 */
export function SpokeQuickImportModal(props: SpokeQuickImportModalProps): react.JSX.Element {
  const [rawInput, setRawInput] = react.useState<string>('');
  const [checkingStatus, setCheckingStatus] = react.useState<boolean>(false);
  const [pluginAvailable, setPluginAvailable] = react.useState<boolean>(true);
  const [existingStatus, setExistingStatus] = react.useState<types.SpokeStatusSnapshot | undefined>(undefined);
  const [importing, setImporting] = react.useState<boolean>(false);
  const [errorText, setErrorText] = react.useState<string | undefined>(undefined);
  const [importedResult, setImportedResult] = react.useState<types.ImportSpokeConfigResponse | undefined>(undefined);
  const activeAbortRef = react.useRef<AbortController | null>(null);

  react.useEffect(() => {
    if (!props.open) {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      setRawInput('');
      setErrorText(undefined);
      setImportedResult(undefined);
      setImporting(false);
      return;
    }

    let cancelled = false;
    setCheckingStatus(true);
    setErrorText(undefined);
    setImportedResult(undefined);
    void api
      .fetchPeerSpokeStatus()
      .then((res) => {
        if (cancelled) return;

        setPluginAvailable(res.available);
        setExistingStatus(res.status);
      })
      .catch(() => {
        if (cancelled) return;

        setPluginAvailable(true);
      })
      .finally(() => {
        if (!cancelled) {
          setCheckingStatus(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [props.open]);

  const parsedInput = react.useMemo(() => spokeInvite.parseSpokeInviteInput(rawInput), [rawInput]);

  let targetRelation: 'none' | 'same_hub' | 'other_hub' = 'none';
  if (parsedInput.kind === 'invite') {
    targetRelation = spokeInvite.compareSpokeTarget({
      status: existingStatus,
      hubHost: parsedInput.hubHost,
    });
  }
  const alreadyConnectedSameHub =
    targetRelation === 'same_hub'
    && existingStatus?.connected === true
    && existingStatus.authenticated === true;

  /** 执行真正的导入请求（带 20 秒 AbortController 超时控制与错误结构化提示）。 */
  const executeImportRequest = async (payload: {
    readonly inviteUrl?: string;
    readonly yamlText?: string;
    readonly targetHost?: string;
  }): Promise<void> => {
    if (importing) return;

    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const timeoutTimer = window.setTimeout(() => controller.abort(), SPOKE_IMPORT_TIMEOUT_MS);

    setImporting(true);
    setErrorText(undefined);
    const prevStatusSnapshot = existingStatus;
    try {
      const res = await api.importPeerSpokeConfig({
        inviteUrl: payload.inviteUrl,
        yamlText: payload.yamlText,
        signal: controller.signal,
      });
      if (res.status !== undefined) {
        setExistingStatus(res.status);
      }
      const autoClosed = await props.onImported({
        result: res,
        previousStatus: prevStatusSnapshot,
      });
      if (!autoClosed) {
        setImportedResult(res);
      }
    } catch (err: unknown) {
      const classified = spokeInvite.classifySpokeImportError({ error: err });
      let nextErrText = classified.userText;
      if (
        (classified.category === 'hub_unreachable' || classified.category === 'timeout')
        && payload.targetHost !== undefined
        && payload.targetHost.length > 0
      ) {
        nextErrText = `${classified.userText}（目标 Hub：${payload.targetHost}）`;
      }
      setErrorText(nextErrText);
    } finally {
      window.clearTimeout(timeoutTimer);
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setImporting(false);
    }
  };

  /** 点击主确认按钮时按解析结果与现有 Hub 连接关系执行校验或确认。 */
  const handleConfirmImport = (): void => {
    if (!pluginAvailable) return;

    if (parsedInput.kind === 'invalid') {
      setErrorText(INVALID_INPUT_HINT_MAP[parsedInput.reason]);
      return;
    }
    if (parsedInput.kind === 'ambiguous') {
      setErrorText('检测到多条候选邀请链接，请先在下方点击选择其中一条');
      return;
    }
    if (parsedInput.kind === 'yaml') {
      void executeImportRequest({ yamlText: parsedInput.yamlText });
      return;
    }

    if (targetRelation === 'other_hub') {
      const prevHubText = existingStatus?.hubUrl ?? '当前 Hub';
      antd.Modal.confirm({
        title: '确认替换当前外部 Hub 连接？',
        content: `本机已连接到 ${prevHubText}，导入新链接将替换为 ${parsedInput.hubHost}（原配置会自动备份，本地供应商不受影响）。`,
        okText: '确认替换并导入',
        cancelText: '取消',
        onOk: () =>
          executeImportRequest({
            inviteUrl: parsedInput.inviteUrl,
            targetHost: parsedInput.hubHost,
          }),
      });
      return;
    }

    void executeImportRequest({
      inviteUrl: parsedInput.inviteUrl,
      targetHost: parsedInput.hubHost,
    });
  };

  let modalWidth: number | string = 520;
  if (props.isCompactViewport) {
    modalWidth = '100%';
  }

  let primaryBtnLabel = '导入并连接';
  if (targetRelation === 'same_hub' && !alreadyConnectedSameHub) {
    primaryBtnLabel = '重新导入以修复连接';
  }

  const canSubmitPrimary =
    pluginAvailable
    && !checkingStatus
    && !importing
    && (parsedInput.kind === 'invite' || parsedInput.kind === 'yaml')
    && !alreadyConnectedSameHub;

  return (
    <antd.Modal
      open={props.open}
      title="导入外部渠道 Bot"
      width={modalWidth}
      onCancel={props.onClose}
      footer={null}
      destroyOnHidden={true}
    >
      <div className="jb-peer-panel">
        {!pluginAvailable && (
          <antd.Alert
            type="warning"
            showIcon
            message="当前实例未启用 peer-node 扩展插件"
            description="请在 config.yaml 的 plugins 列表中加入 - name: peer-node，然后点击设置中的「重读或重启服务」后即可启用节点互联功能。"
          />
        )}

        {pluginAvailable && importedResult !== undefined && (
          <div className="jb-settings-card">
            <antd.Alert
              type="success"
              showIcon
              message={`已接入外部渠道节点 ${importedResult.nodeId}`}
              description={`目标 Hub：${importedResult.hubUrl}（原配置已自动备份，本机供应商未改动）`}
            />
            {importedResult.allowedTools.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {importedResult.allowedTools.map((toolName) => (
                  <antd.Tag key={toolName} color="blue" style={{ marginInlineEnd: 0 }}>
                    {toolName}
                  </antd.Tag>
                ))}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <antd.Button onClick={props.onClose}>关闭</antd.Button>
              <antd.Button
                type="primary"
                icon={<antdIcons.MessageOutlined />}
                onClick={() => {
                  props.onClose();
                  props.onOpenAdvanced();
                }}
              >
                打开好友直连消息窗
              </antd.Button>
            </div>
          </div>
        )}

        {pluginAvailable && importedResult === undefined && (
          <>
            <div style={{ fontSize: 12.5, color: 'var(--jb-text-secondary)' }}>
              直接粘贴好友发来的限时邀请链接、整段聊天转发文本，或 `peer_node:` YAML 配置；系统会自动清洗并仅追加外部渠道节点。
            </div>

            <antd.Input.TextArea
              rows={4}
              autoFocus={true}
              disabled={importing}
              value={rawInput}
              placeholder="例如：https://hub.example.com/jb-cfg/xxxxxx（支持直接粘贴整段聊天转发消息）"
              aria-label="粘贴邀请链接或 YAML 配置"
              onChange={(ev) => {
                setRawInput(ev.target.value);
                setErrorText(undefined);
              }}
            />

            {parsedInput.kind === 'invite' && (
              <div className="jb-settings-card">
                <span className="jb-settings-kv">
                  已识别邀请链接 · 目标 Hub：{parsedInput.hubHost}
                </span>
                <span className="jb-settings-kv" style={{ fontFamily: 'monospace' }}>
                  {parsedInput.maskedUrl}
                </span>
              </div>
            )}

            {parsedInput.kind === 'yaml' && (
              <div className="jb-settings-card">
                <span className="jb-settings-kv">已识别 peer_node YAML 配置文本，将按安全合并模式导入。</span>
              </div>
            )}

            {parsedInput.kind === 'ambiguous' && (
              <div className="jb-settings-card">
                <span className="jb-settings-section__title">检测到多条候选邀请链接，请选择要导入的一条：</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {parsedInput.maskedCandidates.map((maskedUrl, idx) => {
                    const rawCandidate = parsedInput.rawCandidates[idx] ?? '';
                    return (
                      <antd.Button
                        key={maskedUrl}
                        size="small"
                        style={{ textAlign: 'left', justifyContent: 'flex-start' }}
                        onClick={() => {
                          setRawInput(rawCandidate);
                          setErrorText(undefined);
                        }}
                      >
                        {maskedUrl}
                      </antd.Button>
                    );
                  })}
                </div>
              </div>
            )}

            {parsedInput.kind === 'invalid' && rawInput.trim().length > 0 && (
              <antd.Alert
                type="warning"
                showIcon
                message={INVALID_INPUT_HINT_MAP[parsedInput.reason]}
              />
            )}

            {alreadyConnectedSameHub && existingStatus !== undefined && parsedInput.kind === 'invite' && (
              <antd.Alert
                type="info"
                showIcon
                message={`本机已连接该 Hub（节点 ${existingStatus.nodeId}）`}
                description="无需重复导入，可直接打开直连消息窗；若好友重新签发了新凭证，可确认覆盖导入。"
                action={
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <antd.Button
                      size="small"
                      type="primary"
                      onClick={() => {
                        props.onClose();
                        props.onOpenAdvanced();
                      }}
                    >
                      打开直连消息窗
                    </antd.Button>
                    <antd.Popconfirm
                      title="覆盖现有连接凭证？"
                      description="原配置将自动备份，本地供应商与已有 Bot 保持不变。"
                      okText="仍然重新导入"
                      cancelText="取消"
                      onConfirm={() =>
                        void executeImportRequest({
                          inviteUrl: parsedInput.inviteUrl,
                          targetHost: parsedInput.hubHost,
                        })
                      }
                    >
                      <antd.Button size="small" loading={importing}>
                        仍然重新导入
                      </antd.Button>
                    </antd.Popconfirm>
                  </div>
                }
              />
            )}

            {errorText !== undefined && (
              <antd.Alert type="error" showIcon message={errorText} />
            )}

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                marginTop: 4,
              }}
            >
              <antd.Button
                type="link"
                size="small"
                style={{ paddingInline: 0 }}
                onClick={() => {
                  props.onClose();
                  props.onOpenAdvanced();
                }}
              >
                高级配置 / YAML / Hub 管理
              </antd.Button>
              <div style={{ display: 'flex', gap: 8 }}>
                <antd.Button onClick={props.onClose}>取消</antd.Button>
                {!alreadyConnectedSameHub && (
                  <antd.Button
                    type="primary"
                    icon={<antdIcons.LinkOutlined />}
                    loading={importing}
                    disabled={!canSubmitPrimary}
                    onClick={handleConfirmImport}
                  >
                    {primaryBtnLabel}
                  </antd.Button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </antd.Modal>
  );
}
