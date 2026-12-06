/**
 * 积木 AI 「知识库」编辑器底部可折叠「历史演进版本 + 关联会话记录」紧凑区组件（KnowledgeFooterPanel）：
 * 挂载方：web/plugins/knowledge/KnowledgeEditorPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as httpBase from '../../core/HttpBase.ts';
import * as thinkingGraphApi from '../../core/ThinkingGraphApi.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/**
 * 优先调用 POST ./api/kb/docs 保存知识文档；仅当接口返回 404 时兼容回退至思考图写入接口。
 * 调用方：KnowledgeView.tsx、KnowledgeEditorPane.tsx、KnowledgeSubitemsSection.tsx、本模块双链同步。
 * @param payload 知识文档创建或更新载荷。
 * @returns 保存并规整后的知识节点快照。
 */
export async function saveKbNode(
  payload: thinkingGraphApi.UpsertThinkingNodePayload,
): Promise<mapTypes.ThinkingNodeItem> {
  try {
    const res = await thinkingGraphApi.upsertKbDoc(payload);
    return res.doc;
  } catch (err: unknown) {
    if (err instanceof httpBase.WebApiError && err.statusCode === 404) {
      const fallbackRes = await thinkingGraphApi.upsertThinkingNode(payload);
      return fallbackRes.node;
    }
    throw err;
  }
}

/**
 * 优先调用 DELETE ./api/kb/docs/:id 删除知识文档；仅当接口返回 404 时兼容回退至思考图删除接口。
 * 调用方：KnowledgeEditorPane.tsx、KnowledgeSubitemsSection.tsx。
 * @param input 待删除文档 ID。
 * @returns 已删除节点 ID 列表。
 */
export async function deleteKbNode(input: {
  readonly id: string;
}): Promise<readonly string[]> {
  try {
    const res = await thinkingGraphApi.deleteKbDoc({ id: input.id });
    return res.deletedIds;
  } catch (err: unknown) {
    if (err instanceof httpBase.WebApiError && err.statusCode === 404) {
      const fallbackRes = await thinkingGraphApi.deleteThinkingNode({ nodeId: input.id });
      return fallbackRes.deletedIds;
    }
    throw err;
  }
}

/** 收集与指定知识节点建立双向或父子关联的邻居节点 ID 列表。 */
export function collectLinkedKnowledgeIds(input: {
  readonly node: mapTypes.ThinkingNodeItem;
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
}): readonly string[] {
  const set = new Set<string>();
  for (const other of input.allNodes) {
    if (other.id === input.node.id) {
      continue;
    }
    const isLinked =
      input.node.links.includes(other.id)
      || other.links.includes(input.node.id)
      || input.node.parentId === other.id
      || other.parentId === input.node.id;
    if (isLinked) { set.add(other.id); }
  }
  return [...set];
}

/** 批量同步双向链接 [[关联知识]] 增删变更到服务端。 */
export async function syncBidirectionalLinks(input: {
  readonly node: mapTypes.ThinkingNodeItem;
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly prevLinkedIds: readonly string[];
  readonly nextLinkedIds: readonly string[];
}): Promise<boolean> {
  const prevSet = new Set(input.prevLinkedIds);
  const nextSet = new Set(input.nextLinkedIds);
  const added = input.nextLinkedIds.filter((id) => !prevSet.has(id));
  const removed = input.prevLinkedIds.filter((id) => !nextSet.has(id));
  if (added.length === 0 && removed.length === 0) return false;

  const nodeById = new Map(input.allNodes.map((item) => [item.id, item]));
  const tasks: Promise<unknown>[] = [];
  for (const addId of added) {
    tasks.push(saveKbNode({
      id: input.node.id,
      botId: input.node.botId,
      title: input.node.title,
      linkNodeId: addId,
      actor: 'human/manual',
    }));
  }
  for (const remId of removed) {
    const other = nodeById.get(remId);
    let selfParent: string | undefined;
    if (input.node.parentId === remId) { selfParent = ''; }
    tasks.push(saveKbNode({
      id: input.node.id,
      botId: input.node.botId,
      title: input.node.title,
      parentId: selfParent,
      unlinkNodeId: remId,
      actor: 'human/manual',
    }));
    if (other !== undefined && other.parentId === input.node.id) {
      tasks.push(saveKbNode({
        id: other.id,
        botId: other.botId,
        title: other.title,
        parentId: '',
        unlinkNodeId: input.node.id,
        actor: 'human/manual',
      }));
    }
  }
  await Promise.all(tasks);
  return true;
}

/** 底部折叠演进历史与关联会话面板属性契约。 */
export interface KnowledgeFooterPanelProps {
  readonly node: mapTypes.ThinkingNodeItem;                              /** 当前知识节点 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];             /** 全量检查与用法台账 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];             /** 同机器人会话目录 */
  readonly onJumpSession: (input: { readonly sessionId: string }) => void; /** 跳转关联会话回调 */
}

/**
 * 渲染底部可折叠的「历史演进版本」与「关联会话记录」紧凑区块。
 * 挂载方：web/plugins/knowledge/KnowledgeEditorPane.tsx。
 * @param props 当前节点、检查台账、会话目录及跳回对话回调。
 * @returns 可折叠底部区块 JSX 元素。
 */
export function KnowledgeFooterPanel(props: KnowledgeFooterPanelProps): react.JSX.Element {
  const [footerOpen, setFooterOpen] = react.useState<boolean>(false);
  const node = props.node;

  const sortedRevisions = [...node.revisions].sort((a, b) => {
    if (a.version !== b.version) return b.version - a.version;

    return b.atMs - a.atMs;
  });

  const sessionMapById = new Map(props.sessionNodes.map((s) => [s.id, s]));
  const nodeRelatedChecks = props.allChecks.filter((c) => c.nodeId === node.id);
  const relatedSessionIds = new Set<string>(node.sessionIds);
  for (const chk of nodeRelatedChecks) {
    if (chk.sessionId.length > 0) { relatedSessionIds.add(chk.sessionId); }
  }
  const linkedSessionItems = [...relatedSessionIds].map((sid) => {
    const sObj = sessionMapById.get(sid);
    let label = `会话 #${sid.slice(-6)}`;
    if (sObj !== undefined) {
      label = formatUtils.getSessionDisplayTitle({
        title: sObj.title,
        promptPreview: sObj.promptPreview,
        fallback: label,
      });
    }
    const matchedChk = nodeRelatedChecks.find((c) => c.sessionId === sid);
    return { sessionId: sid, label, check: matchedChk };
  });

  return (
    <section className="jb-know-editor__footer" aria-label="知识演进历史与关联会话">
      <button
        type="button"
        className="jb-know-editor__footer-toggle"
        aria-expanded={footerOpen}
        onClick={() => setFooterOpen((prev) => !prev)}
      >
        <span className="jb-know-editor__footer-title">
          {footerOpen && <antdIcons.DownOutlined />}
          {!footerOpen && <antdIcons.RightOutlined />}
          <antdIcons.HistoryOutlined />
          <span>
            历史演进版本（{String(sortedRevisions.length)}）· 关联会话记录（{String(linkedSessionItems.length)}）
          </span>
        </span>
        <span className="jb-know-editor__footer-tip">
          {footerOpen && '点击收起'}
          {!footerOpen && '点击展开'}
        </span>
      </button>

      {footerOpen && (
        <div className="jb-know-editor__footer-panel">
          <div className="jb-know-editor__footer-col">
            <div className="jb-know-editor__footer-subhead">历史演进版本</div>
            {sortedRevisions.length === 0 && (
              <div className="jb-know-editor__footer-empty">暂无历史演进快照，修改保存后将自动记录版本</div>
            )}
            {sortedRevisions.length > 0 && (
              <div className="jb-kb-timeline">
                {sortedRevisions.map((rev) => (
                  <div key={`${String(rev.version)}::${String(rev.atMs)}`} className="jb-kb-timeline__item">
                    <div className="jb-kb-timeline__head">
                      <antd.Tag color="blue" className="jb-tag-tight">v{String(rev.version)}</antd.Tag>
                      <span className="jb-kb-timeline__meta">
                        {rev.actor} · {formatUtils.formatDateTimeLabel({ timestampMs: rev.atMs })}
                      </span>
                    </div>
                    <div className="jb-kb-timeline__title">{rev.title}</div>
                    {rev.summary.length > 0 && (
                      <div className="jb-kb-timeline__summary">{rev.summary.slice(0, 180)}</div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="jb-know-editor__footer-col">
            <div className="jb-know-editor__footer-subhead">关联会话记录</div>
            {linkedSessionItems.length === 0 && (
              <div className="jb-know-editor__footer-empty">暂未在任何历史会话中引用此知识</div>
            )}
            {linkedSessionItems.length > 0 && (
              <div className="jb-know-editor__sessions">
                {linkedSessionItems.map((item) => (
                  <button
                    key={item.sessionId}
                    type="button"
                    className="jb-know-session-row"
                    onClick={() => props.onJumpSession({ sessionId: item.sessionId })}
                  >
                    <span className="jb-know-session-row__title">{item.label}</span>
                    <span className="jb-know-session-row__id">#{item.sessionId.slice(-6)}</span>
                    {item.check !== undefined && item.check.note.trim().length > 0 && (
                      <span className="jb-know-session-row__note">{item.check.note.trim()}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
