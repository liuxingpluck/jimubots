/**
 * 积木 AI 「知识库」文档内嵌「子内容（下级知识文件夹）」管理区组件（KnowledgeSubitemsSection）：
 * 1. 展示当前文档的直属子内容（parentId === node.id），支持点击直跳子文档详情与二次确认删除；
 * 2. 顶部内嵌单行极速「+ 添加子内容（回车立即创建）」输入框，回车即创建并留在当前父文档继续拆解。
 * 挂载方：web/plugins/knowledge/KnowledgeEditorPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import type { InputRef } from 'antd';
import * as react from 'react';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import * as masteryWidgets from '../../shared/knowledge-graph/KnowledgeMasteryWidgets.tsx';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as footerPanelMod from './KnowledgeFooterPanel.tsx';
import * as sidebarMod from './KnowledgeSidebar.tsx';

/** 知识库直属子内容管理区组件属性契约。 */
export interface KnowledgeSubitemsSectionProps {
  readonly node: mapTypes.ThinkingNodeItem;                      /** 当前父知识文档对象 */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];       /** 全部知识文档列表（用于提取直属子内容） */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void; /** 点击子内容跳转编辑回调 */
  readonly onGraphMutated: () => void;                           /** 增删子内容成功后刷新图谱回调 */
}

/**
 * 渲染当前知识文档的「子内容（N）」列表与回车极速创建栏。
 * 挂载方：web/plugins/knowledge/KnowledgeEditorPane.tsx。
 * @param props 当前父节点、全量节点数组及跳转与刷新回调。
 * @returns 子内容区块 JSX 元素。
 */
export function KnowledgeSubitemsSection(props: KnowledgeSubitemsSectionProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [titleDraft, setTitleDraft] = react.useState<string>('');
  const [creating, setCreating] = react.useState<boolean>(false);
  const [busyChildId, setBusyChildId] = react.useState<string>('');
  const inputRef = react.useRef<InputRef | null>(null);

  react.useEffect(() => {
    setTitleDraft('');
  }, [props.node.id]);

  const directChildren = react.useMemo(() => {
    const list = props.allNodes.filter((item) => item.parentId === props.node.id);
    return [...list].sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;

      return sidebarMod.getKnowUpdateTime(b) - sidebarMod.getKnowUpdateTime(a);
    });
  }, [props.allNodes, props.node.id]);

  const childCountsMap = react.useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of props.allNodes) {
      if (item.parentId.length > 0) {
        counts.set(item.parentId, (counts.get(item.parentId) ?? 0) + 1);
      }
    }
    return counts;
  }, [props.allNodes]);

  const handleAddSubitem = async (): Promise<void> => {
    const cleanTitle = titleDraft.trim();
    if (cleanTitle.length === 0 || creating) return;

    setCreating(true);
    try {
      await footerPanelMod.saveKbNode({
        botId: props.node.botId,
        parentId: props.node.id,
        nodeType: 'knowledge',
        category: props.node.category,
        title: cleanTitle,
        summary: '',
        tags: [],
        actor: 'human/manual',
      });
      setTitleDraft('');
      props.onGraphMutated();
      void antdMsg.success(`已添加子内容「${cleanTitle}」`);
      if (inputRef.current !== null) {
        inputRef.current.focus();
      }
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '创建子内容失败' }));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteChild = async (childId: string): Promise<void> => {
    if (busyChildId === childId) return;

    setBusyChildId(childId);
    try {
      await footerPanelMod.deleteKbNode({ id: childId });
      props.onGraphMutated();
      void antdMsg.success('已删除子内容');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '删除子内容失败' }));
    } finally {
      setBusyChildId('');
    }
  };

  return (
    <section className="jb-know-subitems" aria-label="直属子内容管理">
      <div className="jb-know-subitems__head">
        <span className="jb-know-subitems__title">
          <antdIcons.FolderOpenOutlined />
          <span>子内容（{String(directChildren.length)}）</span>
        </span>
      </div>

      <div className="jb-know-subitems__add-row">
        <antd.Input
          ref={inputRef}
          size="small"
          disabled={creating}
          value={titleDraft}
          maxLength={60}
          prefix={<antdIcons.PlusOutlined className="jb-icon-cyan" />}
          placeholder="+ 添加子内容（回车立即创建）…"
          aria-label="添加知识子内容"
          onChange={(ev) => setTitleDraft(ev.target.value)}
          onPressEnter={() => void handleAddSubitem()}
        />
        <antd.Button
          size="small"
          type="primary"
          loading={creating}
          disabled={titleDraft.trim().length === 0}
          onClick={() => void handleAddSubitem()}
        >
          添加
        </antd.Button>
      </div>

      {directChildren.length === 0 && (
        <div className="jb-know-subitems__empty">暂无子内容，可在上方输入标题回车拆解下级文档</div>
      )}

      {directChildren.length > 0 && (
        <div className="jb-know-subitems__list" role="list" aria-label="直属子内容列表">
          {directChildren.map((child) => {
            const nestedCount = childCountsMap.get(child.id) ?? 0;
            const mastery = hierarchyLayout.resolveKnowledgeMastery({ tags: child.tags });
            return (
              <div key={child.id} role="listitem" className="jb-know-subitem-row" data-mastery={mastery}>
                <button
                  type="button"
                  className="jb-know-subitem-row__main"
                  title={`点击打开子内容：${child.title}`}
                  onClick={() => props.onSelectNode({ nodeId: child.id })}
                >
                  <span className={`jb-know-dot jb-know-dot--${child.nodeType}`} aria-hidden="true" />
                  <span className="jb-know-subitem-row__title">{child.title}</span>
                  <masteryWidgets.KnowledgeMasteryBadge mastery={mastery} compact />
                  {child.tags.slice(0, 3).map((tag) => (
                    <span key={tag} className="jb-know-subitem-row__tag">#{tag}</span>
                  ))}
                  {nestedCount > 0 && (
                    <span className="jb-know-subitem-row__nested">下级 {String(nestedCount)}</span>
                  )}
                </button>

                <antd.Popconfirm
                  title="确定删除此子内容吗？"
                  description="删除后其下级子内容将一并移除。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void handleDeleteChild(child.id)}
                >
                  <button
                    type="button"
                    className="jb-know-subitem-row__del"
                    disabled={busyChildId === child.id}
                    aria-label={`删除子内容 ${child.title}`}
                    title="删除子内容"
                  >
                    <antdIcons.DeleteOutlined />
                  </button>
                </antd.Popconfirm>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
