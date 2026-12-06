/**
 * 积木 AI 「知识库」右侧宽屏沉浸式 Markdown/TipTap 编辑工作台组件（KnowledgeEditorPane）：
 * 1. 采用 84% 舒适居中阅读列（max-width: 1080px），顶栏支持「← 返回」、复制直达链接、可点父级面包屑与大标题直改；
 * 2. 属性行聚焦「#标签 + 所属上级 + [[关联知识]]」三项核心组织能力（已精简移除冗余分类框与强行约束开关）；
 * 3. 主体全尺寸挂载 RichTextEditor 自动保存正文，下方嵌入 KnowledgeSubitemsSection 管理直属子内容；
 * 4. 底部挂载 KnowledgeFooterPanel 展示可折叠历史演进版本与关联会话记录。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as masteryWidgets from '../../shared/knowledge-graph/KnowledgeMasteryWidgets.tsx';
import * as richTextEditor from '../../shared/RichTextEditor.tsx';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as deepLinkUtils from '../../utils/DeepLinkUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as footerPanelMod from './KnowledgeFooterPanel.tsx';
import * as parentHelper from './KnowledgeParentHelper.ts';
import * as sidebarMod from './KnowledgeSidebar.tsx';
import * as subitemsMod from './KnowledgeSubitemsSection.tsx';

/** 正文停手防抖自动保存延迟（1.2 秒）。 */
const SUMMARY_AUTOSAVE_DEBOUNCE_MS = 1_200;

/** 知识库宽屏编辑区组件属性契约。 */
export interface KnowledgeEditorPaneProps {
  readonly node: mapTypes.ThinkingNodeItem;                           /** 当前选中的知识节点对象 */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];            /** 当前全部知识节点列表 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];          /** 关联检查与用法台账 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];          /** 同机器人会话目录 */
  readonly botName?: string;                                          /** 可选来源机器人展示名称 */
  readonly isDrawer?: boolean;                                        /** 是否在画布右侧抽屉内紧凑渲染 */
  readonly backLabel?: string;                                        /** 返回按钮自定义中文文案 */
  readonly onBackToBoard: () => void;                                 /** 返回知识卡片墙或收起抽屉回调 */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void; /** 跳转父/子知识文档回调 */
  readonly onJumpSession: (input: { readonly botId: string; readonly sessionId: string }) => void; /** 跳回会话 */
  readonly onDeleted: (input: { readonly deletedIds: readonly string[] }) => void; /** 删除清理回调 */
  readonly onGraphMutated: () => void;                                /** 修改保存成功后刷新回调 */
}

/**
 * 渲染宽屏沉浸式知识正文编辑区（返回与面包屑 + 可创分类 + 标签双链 + 富文本 + 子内容 + 折叠演进）。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 * @param props 选中知识节点、全量节点与协同操作回调。
 * @returns 知识编辑主工作区 JSX 元素。
 */
export function KnowledgeEditorPane(props: KnowledgeEditorPaneProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const node = props.node;

  //==========================================================
  //  1. 维护标题/正文草稿、标签输入、保存状态与防串写引用
  //==========================================================
  const [titleDraft, setTitleDraft] = react.useState<string>(node.title);
  const [summaryDraft, setSummaryDraft] = react.useState<string>(node.summary);
  const [tagDraft, setTagDraft] = react.useState<string>('');
  const [savingBody, setSavingBody] = react.useState<boolean>(false);
  const [mutatingMeta, setMutatingMeta] = react.useState<boolean>(false);

  const autosaveTimerRef = react.useRef<number | undefined>(undefined);
  const savingLockRef = react.useRef<boolean>(false);
  const prevNodeIdRef = react.useRef<string>(node.id);
  const prevSavedTitleRef = react.useRef<string>(node.title);
  const prevSavedSummaryRef = react.useRef<string>(node.summary);
  const nodeMetaRef = react.useRef<{
    readonly id: string;
    readonly botId: string;
    readonly title: string;
    readonly savedSummary: string;
  }>({
    id: node.id,
    botId: node.botId,
    title: node.title,
    savedSummary: node.summary,
  });
  nodeMetaRef.current = {
    id: node.id,
    botId: node.botId,
    title: node.title,
    savedSummary: prevSavedSummaryRef.current,
  };
  const titleDraftRef = react.useRef<string>(titleDraft);
  titleDraftRef.current = titleDraft;
  const summaryDraftRef = react.useRef<string>(summaryDraft);
  summaryDraftRef.current = summaryDraft;

  react.useEffect(() => {
    const switchedNode = prevNodeIdRef.current !== node.id;
    if (switchedNode) {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = undefined;
      }
      prevNodeIdRef.current = node.id;
      prevSavedTitleRef.current = node.title;
      prevSavedSummaryRef.current = node.summary;
      setTitleDraft(node.title);
      titleDraftRef.current = node.title;
      setSummaryDraft(node.summary);
      summaryDraftRef.current = node.summary;
      setTagDraft('');
      return;
    }

    if (titleDraftRef.current.trim() === prevSavedTitleRef.current.trim() && node.title !== prevSavedTitleRef.current) {
      prevSavedTitleRef.current = node.title;
      setTitleDraft(node.title);
      titleDraftRef.current = node.title;
    }
    const noLocalChange = summaryDraftRef.current.trim() === prevSavedSummaryRef.current.trim();
    if (noLocalChange && node.summary !== prevSavedSummaryRef.current) {
      prevSavedSummaryRef.current = node.summary;
      setSummaryDraft(node.summary);
      summaryDraftRef.current = node.summary;
    }
  }, [node.id, node.title, node.summary]);

  react.useEffect(() => {
    return () => {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
      }
    };
  }, []);

  const hasUnsavedBody = summaryDraft.trim() !== prevSavedSummaryRef.current.trim();

  //==========================================================
  //  2. 定义标题、自定义分类、强行约束、#标签与正文防抖保存处理器
  //==========================================================
  const commitSummaryDraft = react.useCallback(
    async (input: { readonly showToast: boolean }): Promise<void> => {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = undefined;
      }

      const meta = nodeMetaRef.current;
      const cleanDraft = summaryDraftRef.current.trim();
      if (cleanDraft === meta.savedSummary.trim() || savingLockRef.current) return;

      savingLockRef.current = true;
      setSavingBody(true);
      try {
        await footerPanelMod.saveKbNode({
          id: meta.id,
          botId: meta.botId,
          title: meta.title,
          summary: cleanDraft,
          actor: 'human/manual',
        });
        if (nodeMetaRef.current.id === meta.id) {
          prevSavedSummaryRef.current = cleanDraft;
        }
        if (input.showToast) {
          void antdMsg.success('已保存知识正文');
        }
        props.onGraphMutated();
      } catch (err: unknown) {
        void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存知识正文失败' }));
      } finally {
        savingLockRef.current = false;
        setSavingBody(false);
      }
    },
    [antdMsg, props],
  );

  const handleSummaryChange = (nextMd: string): void => {
    setSummaryDraft(nextMd);
    summaryDraftRef.current = nextMd;
    if (autosaveTimerRef.current !== undefined) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = undefined;
    }
    if (nextMd.trim() === prevSavedSummaryRef.current.trim()) return;

    const scheduledNodeId = node.id;
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined;
      if (nodeMetaRef.current.id === scheduledNodeId) {
        void commitSummaryDraft({ showToast: false });
      }
    }, SUMMARY_AUTOSAVE_DEBOUNCE_MS);
  };

  const handleCommitTitle = async (): Promise<void> => {
    const cleanTitle = titleDraft.trim();
    if (cleanTitle.length === 0) {
      setTitleDraft(node.title);
      return;
    }
    if (cleanTitle === node.title) return;

    setMutatingMeta(true);
    try {
      await footerPanelMod.saveKbNode({
        id: node.id,
        botId: node.botId,
        title: cleanTitle,
        actor: 'human/manual',
      });
      void antdMsg.success('已更新知识标题');
      props.onGraphMutated();
    } catch (err: unknown) {
      setTitleDraft(node.title);
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新知识标题失败' }));
    } finally {
      setMutatingMeta(false);
    }
  };

  const handleUpdateField = async (patch: {
    readonly parentId?: string;
    readonly nodeType?: mapTypes.ThinkingNodeType;
    readonly category?: string;
    readonly mandatory?: boolean;
    readonly tags?: readonly string[];
    readonly successMessage?: string;
  }): Promise<void> => {
    if (mutatingMeta) return;

    setMutatingMeta(true);
    try {
      await footerPanelMod.saveKbNode({
        id: node.id,
        botId: node.botId,
        title: node.title,
        parentId: patch.parentId,
        nodeType: patch.nodeType,
        category: patch.category,
        mandatory: patch.mandatory,
        tags: patch.tags,
        actor: 'human/manual',
      });
      if (patch.successMessage !== undefined && patch.successMessage.length > 0) {
        void antdMsg.success(patch.successMessage);
      }
      props.onGraphMutated();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存属性修改失败' }));
    } finally {
      setMutatingMeta(false);
    }
  };

  const handleCopyDocLink = async (): Promise<void> => {
    const url = deepLinkUtils.buildKnowledgeDocUrl(node.id);
    const copied = await clipboardUtils.copyTextSafe({ text: url });
    if (copied) {
      void antdMsg.success('已复制知识直达链接');
    }
  };

  const handleChangeParent = async (nextParentId: string): Promise<void> => {
    const cleanNext = nextParentId.trim();
    if (cleanNext === node.parentId.trim()) return;

    await handleUpdateField({ parentId: cleanNext, successMessage: '已更新所属上级知识' });
  };

  const handleAddTag = async (): Promise<void> => {
    const tokens = tagDraft.split(/[,，\s;；]+/u);
    const incoming = formatUtils.normalizeTagList({ raw: tokens });
    setTagDraft('');
    if (incoming.length === 0) return;

    const merged = formatUtils.normalizeTagList({ raw: [...node.tags, ...incoming] });
    if (merged.length === node.tags.length) return;

    await handleUpdateField({ tags: merged });
  };

  const handleDeleteNode = async (): Promise<void> => {
    if (mutatingMeta) return;

    setMutatingMeta(true);
    try {
      const deletedIds = await footerPanelMod.deleteKbNode({ id: node.id });
      void antdMsg.success('已删除知识条目');
      props.onDeleted({ deletedIds });
      props.onGraphMutated();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '删除知识条目失败' }));
    } finally {
      setMutatingMeta(false);
    }
  };

  //==========================================================
  //  3. 计算父级面包屑、所属上级与双向链接下拉选项
  //==========================================================
  const ancestors = react.useMemo(
    () => sidebarMod.collectKnowledgeAncestors({ allNodes: props.allNodes, targetId: node.id }),
    [props.allNodes, node.id],
  );

  const parentOptions = react.useMemo(
    () => parentHelper.buildValidParentOptions({ allNodes: props.allNodes, currentNodeId: node.id }),
    [props.allNodes, node.id],
  );

  const linkedIds = react.useMemo(() => footerPanelMod.collectLinkedKnowledgeIds({
    node,
    allNodes: props.allNodes,
  }), [props.allNodes, node]);

  const linkSelectOptions = react.useMemo(
    () => parentHelper.buildKnowledgeLinkOptions({ allNodes: props.allNodes, currentNodeId: node.id }),
    [props.allNodes, node.id],
  );

  const handleLinksChange = async (nextIds: readonly string[]): Promise<void> => {
    if (mutatingMeta) return;

    setMutatingMeta(true);
    try {
      const changed = await footerPanelMod.syncBidirectionalLinks({
        node,
        allNodes: props.allNodes,
        prevLinkedIds: linkedIds,
        nextLinkedIds: nextIds,
      });
      if (changed) { props.onGraphMutated(); }
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新双向链接失败' }));
    } finally {
      setMutatingMeta(false);
    }
  };

  //==========================================================
  //  4. 渲染居中 84% 舒适阅读工作区（返回 + 面包屑 + 编辑区 + 子内容 + 折叠底栏）
  //==========================================================
  let saveStateLabel = '已保存';
  let saveStateClass = 'jb-know-save-pill';
  if (savingBody) {
    saveStateLabel = '保存中…';
    saveStateClass = 'jb-know-save-pill is-saving';
  }
  if (!savingBody && hasUnsavedBody) {
    saveStateLabel = '待保存';
    saveStateClass = 'jb-know-save-pill is-dirty';
  }

  let editorClass = 'jb-know-editor';
  if (props.isDrawer === true) { editorClass += ' jb-know-editor--drawer'; }
  let backBtnLabel = '返回';
  if (props.backLabel !== undefined && props.backLabel.length > 0) { backBtnLabel = props.backLabel; }
  let currentParentValue = node.parentId.trim();
  const hasValidParentOpt = currentParentValue === '' || parentOptions.some((o) => o.value === currentParentValue);
  if (!hasValidParentOpt) { currentParentValue = ''; }
  let botSourceLabel = node.botId;
  if (props.botName !== undefined && props.botName.trim().length > 0) {
    botSourceLabel = props.botName.trim();
  }

  return (
    <main className={editorClass} aria-label="知识库宽屏编辑器">
      <div className="jb-know-editor__inner">
        <header className="jb-know-editor__head">
          <div className="jb-know-editor__nav-row">
            <antd.Button size="small" icon={<antdIcons.ArrowLeftOutlined />} onClick={props.onBackToBoard}>
              {backBtnLabel}
            </antd.Button>
            <antd.Button size="small" icon={<antdIcons.LinkOutlined />} title="复制当前知识的站内直达链接"
              onClick={() => void handleCopyDocLink()}>复制链接</antd.Button>
            <masteryWidgets.KnowledgeMasteryBadge tags={node.tags} />
            {botSourceLabel.length > 0 && (
              <span className="jb-know-editor__bot-pill" title={`来源机器人：${botSourceLabel}`}>{botSourceLabel}</span>
            )}

            {ancestors.length > 0 && (
              <div className="jb-know-editor__breadcrumb" aria-label="所属上级文档路径">
                <antdIcons.FolderOpenOutlined className="jb-know-editor__meta-icon" />
                {ancestors.map((anc, idx) => (
                  <react.Fragment key={anc.id}>
                    {idx > 0 && <span className="jb-know-editor__crumb-sep">/</span>}
                    <button type="button" className="jb-know-editor__crumb-btn" title={`打开上级：${anc.title}`}
                      onClick={() => props.onSelectNode({ nodeId: anc.id })}>{anc.title}</button>
                  </react.Fragment>
                ))}
                <antd.Button type="link" size="small" className="jb-know-editor__promote-btn" disabled={mutatingMeta}
                  onClick={() => void handleUpdateField({ parentId: '', successMessage: '已更新所属上级知识' })}>
                  移为顶层
                </antd.Button>
              </div>
            )}

            {node.sourceUrl !== undefined && node.sourceUrl.length > 0 && (
              <span className="jb-know-editor__source-pill" title={node.sourceUrl}>来源：{node.sourceUrl}</span>
            )}
          </div>

          <div className="jb-know-editor__head-row">
            <antd.Input className="jb-know-editor__title-input" value={titleDraft} maxLength={60}
              placeholder="输入知识条目大标题…" aria-label="知识条目标题"
              onChange={(ev) => setTitleDraft(ev.target.value)} onBlur={() => void handleCommitTitle()}
              onPressEnter={(ev) => ev.currentTarget.blur()} />
            <span className={saveStateClass}>{saveStateLabel}</span>
            <antd.Button type="primary" size="small" icon={<antdIcons.SaveOutlined />} loading={savingBody}
              disabled={!hasUnsavedBody} onClick={() => void commitSummaryDraft({ showToast: true })}>保存</antd.Button>
            <antd.Popconfirm title="确定删除此知识条目吗？" okText="确认删除" cancelText="取消"
              description="删除后将同步清理下级子内容、关联检查台账与双链。" okButtonProps={{ danger: true }}
              onConfirm={() => void handleDeleteNode()}>
              <antd.Button size="small" danger icon={<antdIcons.DeleteOutlined />} aria-label="删除知识条目" />
            </antd.Popconfirm>
          </div>

          <div className="jb-know-editor__meta-row">
            <div className="jb-know-editor__tags-wrap">
              <antdIcons.TagOutlined className="jb-know-editor__meta-icon" />
              {node.tags.map((tag) => (
                <antd.Tag key={tag} color="blue" closable className="jb-tag-tight"
                  onClose={(ev) => {
                    ev.preventDefault();
                    void handleUpdateField({ tags: node.tags.filter((t) => t !== tag) });
                  }}>#{tag}</antd.Tag>
              ))}
              <antd.Input size="small" className="jb-know-editor__tag-input" value={tagDraft}
                placeholder="+ 标签回车…" aria-label="新增知识标签"
                onChange={(ev) => setTagDraft(ev.target.value)} onPressEnter={() => void handleAddTag()} />
            </div>

            <div className="jb-know-editor__parent-wrap">
              <antdIcons.ApartmentOutlined className="jb-know-editor__meta-icon" />
              <span className="jb-know-editor__meta-label">所属上级</span>
              <antd.Select<string> size="small" showSearch={{ optionFilterProp: 'label' }} virtual
                popupMatchSelectWidth={false} className="jb-know-editor__parent-select" aria-label="所属上级知识"
                value={currentParentValue} options={parentOptions} disabled={mutatingMeta}
                onChange={(val) => void handleChangeParent(val)} />
            </div>

            <div className="jb-know-editor__links-wrap">
              <antdIcons.LinkOutlined className="jb-know-editor__meta-icon" />
              <antd.Select<string[]> mode="multiple" size="small" allowClear showSearch={{ optionFilterProp: 'label' }}
                virtual maxTagCount="responsive" popupMatchSelectWidth={false} className="jb-know-editor__link-select"
                placeholder="[[关联知识]] 增删双链…" aria-label="双向链接关联知识选择" value={[...linkedIds]}
                options={linkSelectOptions} disabled={mutatingMeta}
                onChange={(vals) => void handleLinksChange(vals)} />
            </div>
          </div>
        </header>

        <div className="jb-know-editor__body">
          <richTextEditor.RichTextEditor
            key={node.id}
            value={summaryDraft}
            placeholder="沉淀知识正文、约束规则或工具手册（支持粘贴截图/拖入附件，停手 1.2s 自动保存，Ctrl+Enter 立即保存）…"
            ariaLabel="知识库正文 Markdown 编辑器"
            minHeightPx={320}
            onChange={handleSummaryChange}
            onBlur={() => {
              if (summaryDraftRef.current.trim() !== nodeMetaRef.current.savedSummary.trim()) {
                void commitSummaryDraft({ showToast: false });
              }
            }}
            onSubmitShortcut={() => void commitSummaryDraft({ showToast: true })}
          />
        </div>

        <subitemsMod.KnowledgeSubitemsSection
          node={node}
          allNodes={props.allNodes}
          onSelectNode={props.onSelectNode}
          onGraphMutated={props.onGraphMutated}
        />

        <footerPanelMod.KnowledgeFooterPanel
          node={node}
          allChecks={props.allChecks}
          sessionNodes={props.sessionNodes}
          onJumpSession={({ sessionId }) => props.onJumpSession({ botId: node.botId, sessionId })}
        />
      </div>
    </main>
  );
}
