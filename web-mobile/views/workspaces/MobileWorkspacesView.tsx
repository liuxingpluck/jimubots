/**
 * 积木 AI 独立手机端「工作区」两级钻取主协调容器：
 * 1. 自动加载选中工作区会话树并在后台 4 秒静默刷新（页面隐藏时自动跳过）；
 * 2. 一级展示树形会话目录（MobileWorkspaceTreeView），点击节点或「+ 新对话」钻取至二级全屏对话页；
 * 3. 一体挂载安全相对文件抽屉与新建工作区弹窗；
 * 4. 挂载方：web-mobile/App.tsx。
 */
import * as react from 'react';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as createModalMod from './MobileWorkspaceCreateModal.tsx';
import * as filesDrawerMod from './MobileWorkspaceFilesDrawer.tsx';
import * as sessionViewMod from './MobileWorkspaceSessionView.tsx';
import * as treeViewMod from './MobileWorkspaceTreeView.tsx';

/** 工作区树形会话静默轮询周期（4 秒）。 */
const WORKSPACE_POLL_MS = 4_000;

/**
 * 渲染手机端工作区两级钻取主视图。
 * 挂载方：web-mobile/App.tsx。
 * @returns 工作区主视图 JSX 元素。
 */
export function MobileWorkspacesView(): react.JSX.Element {
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);

  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const inSessionView = workspaceStoreMod.useWorkspaceStore((state) => state.inSessionView);
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);

  react.useEffect(() => {
    if (workspaces.length === 0) {
      void loadWorkspaces({ silent: false });
    }
  }, [workspaces.length, loadWorkspaces]);

  react.useEffect(() => {
    if (selectedWorkspaceId.length === 0) return undefined;

    void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: false });
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: true });
    }, WORKSPACE_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [selectedWorkspaceId, loadWorkspaceMap]);

  return (
    <section className="jb-m-workspaces-view" aria-label="手机端工作区视图">
      {!inSessionView && (
        <treeViewMod.MobileWorkspaceTreeView
          onOpenCreateWorkspace={() => setCreateOpen(true)}
        />
      )}

      {inSessionView && <sessionViewMod.MobileWorkspaceSessionView />}

      <filesDrawerMod.MobileWorkspaceFilesDrawer />

      <createModalMod.MobileWorkspaceCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
      />
    </section>
  );
}
