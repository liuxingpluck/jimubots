/**
 * 积木 AI 思考网节点检查面板状态与交互编排 Hook（归属 web/plugins/session-map/）：
 * 1. 管理行内标题、#标签、Markdown 正文草稿、1.2s 防抖自动保存、失焦保存与快捷键立即保存；
 * 2. 计算双链关系、本轮工具调用明细、会话命中备注与倒序历史版本，并封装增删改与双链同步请求；
 * 3. 调用方：web/plugins/session-map/ThinkingNodeInspector.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as thinkingGraphApi from '../../core/ThinkingGraphApi.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import type * as footerMod from './ThinkingInspectorFooter.tsx';
import * as parts from './ThinkingNodeInspectorParts.tsx';

/** Markdown 正文停手防抖自动保存延迟（1.2 秒）。 */
const SUMMARY_AUTOSAVE_DEBOUNCE_MS = 1_200;

/** 思考网节点检查面板状态编排 Hook 入参契约。 */
export interface UseThinkingNodeInspectorInput {
  /** 当前归属机器人 ID。 */
  readonly botId: string;
  /** 当前选中的正式知识节点。 */
  readonly node: mapTypes.ThinkingNodeItem | undefined;
  /** 当前选中的未建档虚拟工具。 */
  readonly virtualTool: types.ToolCatalogEntry | undefined;
  /** 当前激活展示的节点或虚拟工具标识键。 */
  readonly activeId: string;
  /** 当前选中的 20 位会话 ID。 */
  readonly activeSessionId: string;
  /** 同机器人全部正式知识节点。 */
  readonly allThinkingNodes: readonly mapTypes.ThinkingNodeItem[];
  /** 同机器人全部用法与约束台账。 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  /** 同机器人或工作区全部会话节点。 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];
  /** 选中另一知识圆点回调。 */
  readonly onSelectDot: (input: {
    /** 目标知识节点 ID。 */
    readonly nodeId: string;
  }) => void;
  /** 增删改登记成功刷新回调。 */
  readonly onGraphMutated: () => void;
}

/**
 * 托管思考网节点检查面板的全部草稿防抖保存、元信息直改、双链同步与台账登记逻辑。
 * 调用方：web/plugins/session-map/ThinkingNodeInspector.tsx。
 * @param input 选中节点/虚工具、全量图谱与交互回调。
 * @returns 面板展示所需派生数据、保存态及全部事件处理器。
 */
export function useThinkingNodeInspectorState(input: UseThinkingNodeInspectorInput) {
  const { message: antdMsg } = antd.App.useApp();
  const node = input.node;
  const virtualTool = input.virtualTool;

  let nodeBotId = '';
  let nodeTitle = '';
  let nodeSummary = '';
  if (node !== undefined) {
    nodeBotId = node.botId;
    nodeTitle = node.title;
    nodeSummary = node.summary;
  }

  // ==================== 1. 维护行内标题/正文/标签草稿与防串写引用 ====================
  const [titleDraft, setTitleDraft] = react.useState<string>(nodeTitle);
  const [summaryDraft, setSummaryDraft] = react.useState<string>(nodeSummary);
  const [tagDraft, setTagDraft] = react.useState<string>('');
  const [savingBody, setSavingBody] = react.useState<boolean>(false);
  const [mutatingMeta, setMutatingMeta] = react.useState<boolean>(false);
  const [submitting, setSubmitting] = react.useState<boolean>(false);
  const [activeTab, setActiveTab] = react.useState<footerMod.InspectorFooterTab>('');

  const autosaveTimerRef = react.useRef<number | undefined>(undefined);
  const savingLockRef = react.useRef<boolean>(false);
  const prevNodeIdRef = react.useRef<string>(input.activeId);
  const prevSavedTitleRef = react.useRef<string>(nodeTitle);
  const prevSavedSummaryRef = react.useRef<string>(nodeSummary);
  const nodeMetaRef = react.useRef<{
    readonly id: string;
    readonly botId: string;
    readonly title: string;
    readonly savedSummary: string;
    readonly sessionId: string;
  }>({
    id: input.activeId,
    botId: nodeBotId,
    title: nodeTitle,
    savedSummary: nodeSummary,
    sessionId: input.activeSessionId,
  });
  nodeMetaRef.current = {
    id: input.activeId,
    botId: nodeBotId,
    title: nodeTitle,
    savedSummary: prevSavedSummaryRef.current,
    sessionId: input.activeSessionId,
  };
  const titleDraftRef = react.useRef<string>(titleDraft);
  titleDraftRef.current = titleDraft;
  const summaryDraftRef = react.useRef<string>(summaryDraft);
  summaryDraftRef.current = summaryDraft;
  const onGraphMutatedRef = react.useRef<() => void>(input.onGraphMutated);
  onGraphMutatedRef.current = input.onGraphMutated;

  react.useEffect(() => {
    const switchedNode = prevNodeIdRef.current !== input.activeId;
    if (switchedNode) {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = undefined;
      }
      prevNodeIdRef.current = input.activeId;
      prevSavedTitleRef.current = nodeTitle;
      prevSavedSummaryRef.current = nodeSummary;
      setTitleDraft(nodeTitle);
      titleDraftRef.current = nodeTitle;
      setSummaryDraft(nodeSummary);
      summaryDraftRef.current = nodeSummary;
      setTagDraft('');
      setActiveTab('');
      return;
    }

    if (
      titleDraftRef.current.trim() === prevSavedTitleRef.current.trim()
      && nodeTitle !== prevSavedTitleRef.current
    ) {
      prevSavedTitleRef.current = nodeTitle;
      setTitleDraft(nodeTitle);
      titleDraftRef.current = nodeTitle;
    }
    const noLocalChange = summaryDraftRef.current.trim() === prevSavedSummaryRef.current.trim();
    if (noLocalChange && nodeSummary !== prevSavedSummaryRef.current) {
      prevSavedSummaryRef.current = nodeSummary;
      setSummaryDraft(nodeSummary);
      summaryDraftRef.current = nodeSummary;
    }
  }, [input.activeId, nodeTitle, nodeSummary]);

  react.useEffect(() => {
    return () => {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
      }
    };
  }, []);

  // ==================== 2. 定义 Markdown 正文防抖/失焦/快捷键保存回调 ====================
  const commitSummaryDraft = react.useCallback(
    async (args: {
      /** 是否在保存成功后弹出轻提示。 */
      readonly showToast: boolean;
    }): Promise<void> => {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = undefined;
      }

      const meta = nodeMetaRef.current;
      const cleanDraft = summaryDraftRef.current.trim();
      if (meta.id.length === 0 || meta.id.startsWith('vtool::')) return;
      if (cleanDraft === meta.savedSummary.trim() || savingLockRef.current) return;

      savingLockRef.current = true;
      setSavingBody(true);
      try {
        await thinkingGraphApi.upsertThinkingNode({
          id: meta.id,
          botId: meta.botId,
          title: meta.title,
          summary: cleanDraft,
          actor: 'human/manual',
          sessionId: meta.sessionId,
        });
        if (nodeMetaRef.current.id === meta.id) {
          prevSavedSummaryRef.current = cleanDraft;
        }
        if (args.showToast) {
          void antdMsg.success('已保存知识正文');
        }
        onGraphMutatedRef.current();
      } catch (err: unknown) {
        void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存知识正文失败' }));
      } finally {
        savingLockRef.current = false;
        setSavingBody(false);
      }
    },
    [antdMsg],
  );

  const handleSummaryChange = (nextMd: string): void => {
    setSummaryDraft(nextMd);
    summaryDraftRef.current = nextMd;
    if (autosaveTimerRef.current !== undefined) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = undefined;
    }
    if (node === undefined || nextMd.trim() === prevSavedSummaryRef.current.trim()) return;

    const scheduledNodeId = node.id;
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined;
      if (nodeMetaRef.current.id === scheduledNodeId) {
        void commitSummaryDraft({ showToast: false });
      }
    }, SUMMARY_AUTOSAVE_DEBOUNCE_MS);
  };

  const handleSummaryBlur = (): void => {
    if (summaryDraftRef.current.trim() !== nodeMetaRef.current.savedSummary.trim()) {
      void commitSummaryDraft({ showToast: false });
    }
  };

  // ==================== 3. 定义虚拟工具转存、行内改名、标签/类型更新与双链台账操作 ====================
  const handlePromoteVirtualTool = async (): Promise<void> => {
    if (virtualTool === undefined || input.botId.length === 0 || submitting) return;

    setSubmitting(true);
    try {
      const created = await thinkingGraphApi.upsertThinkingNode({
        botId: input.botId,
        nodeType: 'tool',
        toolName: virtualTool.name,
        title: virtualTool.name.trim().slice(0, 20),
        summary: virtualTool.description.trim(),
        tags: formatUtils.normalizeTagList({ raw: ['工具', virtualTool.owner] }),
        actor: 'human/manual',
        sessionId: input.activeSessionId,
      });
      void antdMsg.success('已转存为正式工具知识节点');
      input.onGraphMutated();
      input.onSelectDot({ nodeId: created.node.id });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '转存工具节点失败' }));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCommitTitle = async (): Promise<void> => {
    if (node === undefined) return;

    const cleanTitle = titleDraft.trim();
    if (cleanTitle.length === 0) {
      setTitleDraft(node.title);
      return;
    }
    if (cleanTitle === node.title || mutatingMeta) return;

    setMutatingMeta(true);
    try {
      await thinkingGraphApi.upsertThinkingNode({
        id: node.id,
        botId: node.botId,
        title: cleanTitle,
        actor: 'human/manual',
        sessionId: input.activeSessionId,
      });
      prevSavedTitleRef.current = cleanTitle;
      void antdMsg.success('已更新节点标题');
      input.onGraphMutated();
    } catch (err: unknown) {
      setTitleDraft(node.title);
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新节点标题失败' }));
    } finally {
      setMutatingMeta(false);
    }
  };

  const handleUpdateField = async (patch: {
    readonly nodeType?: mapTypes.ThinkingNodeType;
    readonly mandatory?: boolean;
    readonly tags?: readonly string[];
  }): Promise<void> => {
    if (node === undefined || mutatingMeta) return;

    setMutatingMeta(true);
    try {
      await thinkingGraphApi.upsertThinkingNode({
        id: node.id,
        botId: node.botId,
        title: node.title,
        nodeType: patch.nodeType,
        mandatory: patch.mandatory,
        tags: patch.tags,
        toolName: node.toolName,
        actor: 'human/manual',
        sessionId: input.activeSessionId,
      });
      input.onGraphMutated();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存属性修改失败' }));
    } finally {
      setMutatingMeta(false);
    }
  };

  const handleAddTag = async (): Promise<void> => {
    if (node === undefined) return;

    const tokens = tagDraft.split(/[,，\s;；]+/u);
    const incoming = formatUtils.normalizeTagList({ raw: tokens });
    setTagDraft('');
    if (incoming.length === 0) return;

    const merged = formatUtils.normalizeTagList({ raw: [...node.tags, ...incoming] });
    if (merged.length === node.tags.length) return;

    await handleUpdateField({ tags: merged });
  };

  const handleDeleteNode = async (): Promise<void> => {
    if (node === undefined) return;

    try {
      await thinkingGraphApi.deleteThinkingNode({ nodeId: node.id });
      input.onSelectDot({ nodeId: '' });
      void antdMsg.success('已删除该知识节点');
      input.onGraphMutated();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '删除节点失败' }));
    }
  };

  const handleRegisterCheck = async (args: {
    readonly status: 'used' | 'traversed' | 'followed' | 'waived';
    readonly orderIndex: number;
    readonly note: string;
  }): Promise<boolean> => {
    if (node === undefined) return false;

    const cleanNote = args.note.trim();
    if (input.activeSessionId.length === 0) {
      void antdMsg.warning('请先在左侧对话树选定会话后再登记');
      return false;
    }
    if (cleanNote.length === 0 || submitting) {
      if (cleanNote.length === 0) { void antdMsg.warning('必须填写用法启发或读过弃用原因'); }
      return false;
    }
    setSubmitting(true);
    try {
      await thinkingGraphApi.registerThinkingCheck({
        botId: node.botId,
        nodeId: node.id,
        sessionId: input.activeSessionId,
        actor: 'human/manual',
        status: args.status,
        orderIndex: args.orderIndex,
        usageKind: args.status,
        note: cleanNote,
      });
      void antdMsg.success('已登记本会话命中用法备注');
      input.onGraphMutated();
      return true;
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '登记命中备注失败' }));
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddLink = async (args: { readonly targetId: string }): Promise<void> => {
    if (node === undefined || submitting) return;

    const target = input.allThinkingNodes.find((n) => n.id === args.targetId);
    if (target === undefined) return;

    setSubmitting(true);
    try {
      const tasks: Promise<unknown>[] = [thinkingGraphApi.upsertThinkingNode({
        id: node.id,
        botId: node.botId,
        title: node.title,
        linkNodeId: target.id,
        actor: 'human/manual',
        sessionId: input.activeSessionId,
      })];
      if (!target.links.includes(node.id)) {
        tasks.push(thinkingGraphApi.upsertThinkingNode({
          id: target.id,
          botId: target.botId,
          title: target.title,
          linkNodeId: node.id,
          actor: 'human/manual',
          sessionId: input.activeSessionId,
        }));
      }
      await Promise.all(tasks);
      void antdMsg.success(`已双边关联「${target.title}」`);
      input.onGraphMutated();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '建立双链失败' }));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveLink = async (args: { readonly other: mapTypes.ThinkingNodeItem }): Promise<void> => {
    if (node === undefined || submitting) return;

    const other = args.other;
    setSubmitting(true);
    try {
      const pairs: readonly [mapTypes.ThinkingNodeItem, mapTypes.ThinkingNodeItem][] = [
        [node, other],
        [other, node],
      ];
      const tasks: Promise<unknown>[] = [];
      for (const [src, dst] of pairs) {
        let nextParent: string | undefined;
        if (src.parentId === dst.id) { nextParent = ''; }
        if (src.links.includes(dst.id) || nextParent !== undefined) {
          tasks.push(thinkingGraphApi.upsertThinkingNode({
            id: src.id,
            botId: src.botId,
            title: src.title,
            parentId: nextParent,
            unlinkNodeId: dst.id,
            actor: 'human/manual',
            sessionId: input.activeSessionId,
          }));
        }
      }
      await Promise.all(tasks);
      void antdMsg.success(`已双边解除与「${other.title}」的双链`);
      input.onGraphMutated();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '解除双链失败' }));
    } finally {
      setSubmitting(false);
    }
  };

  // ==================== 4. 派生双链列表、本轮工具明细、会话摘要与演进版本 ====================
  let linkedNodes: readonly mapTypes.ThinkingNodeItem[] = [];
  let linkableOptions: readonly { readonly value: string; readonly label: string }[] = [];
  let toolInvocations: readonly mapTypes.ThinkingCheckItem[] = [];
  let nodeChecks: readonly mapTypes.ThinkingCheckItem[] = [];
  let sortedRevisions: readonly mapTypes.ThinkingNodeRevision[] = [];

  if (node !== undefined) {
    linkedNodes = input.allThinkingNodes.filter((other) => {
      if (other.id === node.id) return false;

      return node.links.includes(other.id)
        || other.links.includes(node.id)
        || node.parentId === other.id
        || other.parentId === node.id;
    });
    const linkedIdSet = new Set(linkedNodes.map((n) => n.id));
    linkableOptions = input.allThinkingNodes
      .filter((other) => other.id !== node.id && !linkedIdSet.has(other.id))
      .map((other) => ({
        value: other.id,
        label: `${other.title}（${parts.NODE_TYPE_META[other.nodeType].label}）`,
      }));
    toolInvocations = parts.filterAndSortToolChecks({
      allChecks: input.allChecks,
      activeSessionId: input.activeSessionId,
      nodeId: node.id,
      toolName: node.toolName,
    });
    nodeChecks = input.allChecks.filter((chk) => {
      if (chk.nodeId !== node.id) return false;
      if (input.activeSessionId.length > 0) return chk.sessionId === input.activeSessionId;

      return true;
    });
    sortedRevisions = [...node.revisions].sort((a, b) => {
      if (a.version !== b.version) return b.version - a.version;

      return b.atMs - a.atMs;
    });
  }

  const sessionById = new Map(input.sessionNodes.map((s) => [s.id, s]));
  const activeSessionObj = sessionById.get(input.activeSessionId);
  let activeSessionText = '请先在左侧对话树选定会话';
  if (input.activeSessionId.length > 0) {
    activeSessionText = `#${input.activeSessionId.slice(-6)}`;
    if (activeSessionObj !== undefined) {
      const sTitle = formatUtils.getSessionDisplayTitle({
        title: activeSessionObj.title,
        promptPreview: activeSessionObj.promptPreview,
        fallback: '',
      });
      if (sTitle.length > 0) { activeSessionText = `#${input.activeSessionId.slice(-6)} · ${sTitle.slice(0, 22)}`; }
    }
  }

  const hasUnsavedBody = summaryDraft.trim() !== prevSavedSummaryRef.current.trim();

  return {
    titleDraft,
    setTitleDraft,
    summaryDraft,
    tagDraft,
    setTagDraft,
    savingBody,
    mutatingMeta,
    submitting,
    activeTab,
    setActiveTab,
    hasUnsavedBody,
    linkedNodes,
    linkableOptions,
    activeSessionText,
    toolInvocations,
    nodeChecks,
    sortedRevisions,
    commitSummaryDraft,
    handleSummaryChange,
    handleSummaryBlur,
    handlePromoteVirtualTool,
    handleCommitTitle,
    handleUpdateField,
    handleAddTag,
    handleDeleteNode,
    handleRegisterCheck,
    handleAddLink,
    handleRemoveLink,
  };
}
