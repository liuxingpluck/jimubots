/**
 * 积木 AI 工作区安全相对文件浏览器抽屉组件（WorkspaceFilesDrawer）：
 * 1. 展示受控过滤后的相对目录与文件清单，支持逐级下钻与返回上级，严禁暴露宿主机绝对路径；
 * 2. 文件尺寸格式化统一复用 web/utils/FormatUtils.ts；
 * 3. 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/**
 * 渲染右侧「工作区文件」安全相对目录浏览抽屉。
 * 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 * @returns 工作区文件抽屉 JSX 元素。
 */
export function WorkspaceFilesDrawer(): react.JSX.Element {

  //==========================================================
  //  1. 订阅文件浏览抽屉状态与目录路径分段
  //==========================================================
  /** 文件抽屉是否处于打开态。 */
  const open = workspaceStoreMod.useWorkspaceStore((state) => state.filesDrawerOpen);
  /** 当前选中的工作区 ID。 */
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  /** 全部工作区列表（用于解析展示名称）。 */
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  /** 当前相对目录路径字符串。 */
  const filesPath = workspaceStoreMod.useWorkspaceStore((state) => state.filesPath);
  /** 当前目录文件与子目录条目列表。 */
  const filesEntries = workspaceStoreMod.useWorkspaceStore((state) => state.filesEntries);
  /** 是否触发 200 条展示截断上限。 */
  const filesTruncated = workspaceStoreMod.useWorkspaceStore((state) => state.filesTruncated);
  /** 文件清单拉取中状态。 */
  const loadingFiles = workspaceStoreMod.useWorkspaceStore((state) => state.loadingFiles);
  /** 文件清单加载失败中文提示。 */
  const filesError = workspaceStoreMod.useWorkspaceStore((state) => state.filesError);
  /** 关闭文件抽屉动作。 */
  const closeFilesDrawer = workspaceStoreMod.useWorkspaceStore((state) => state.closeFilesDrawer);
  /** 加载指定相对子目录清单动作。 */
  const loadWorkspaceFiles = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceFiles);

  /** 当前选中的工作区摘要对象。 */
  const selectedWs = react.useMemo(() => {
    return workspaces.find((item) => item.id === selectedWorkspaceId);
  }, [workspaces, selectedWorkspaceId]);

  /** 抽屉标题展示的工作区名称。 */
  let wsTitle = selectedWorkspaceId;
  if (selectedWs !== undefined) {
    wsTitle = selectedWs.name;
  }

  /** 当前相对路径拆解出的面包屑层级段数组。 */
  const segments = react.useMemo(() => {
    if (filesPath === '.' || filesPath.trim().length === 0) return [];

    return filesPath.split('/').filter((seg) => seg.length > 0);
  }, [filesPath]);

  //==========================================================
  //  2. 处理目录跳转与返回上级导航
  //==========================================================
  /** 跳转到当前工作区下的指定相对目录并加载条目。 */
  const navigateTo = (subPath: string): void => {
    if (selectedWorkspaceId.length === 0 || loadingFiles) return;

    void loadWorkspaceFiles({ workspaceId: selectedWorkspaceId, subPath, silent: false });
  };

  /** 返回当前相对目录的上一级（已在顶层则返回根目录）。 */
  const handleGoUp = (): void => {
    if (segments.length <= 1) {
      navigateTo('.');
      return;
    }
    navigateTo(segments.slice(0, -1).join('/'));
  };

  return (
    <antd.Drawer
      title={
        <div className="jb-ws-files__head">
          <antdIcons.FolderOpenOutlined className="jb-icon-cyan" />
          <span>工作区文件 · {wsTitle}</span>
        </div>
      }
      placement="right"
      size={480}
      open={open}
      onClose={closeFilesDrawer}
      extra={
        <antd.Button
          size="small"
          icon={<antdIcons.ReloadOutlined />}
          loading={loadingFiles}
          onClick={() => navigateTo(filesPath)}
        >
          刷新
        </antd.Button>
      }
    >
      <div className="jb-ws-files">
        <div className="jb-ws-files__nav">
          <antd.Button
            size="small"
            icon={<antdIcons.ArrowLeftOutlined />}
            disabled={segments.length === 0 || loadingFiles}
            onClick={handleGoUp}
          >
            上级
          </antd.Button>

          <div className="jb-ws-files__crumbs">
            <button
              type="button"
              className="jb-ws-files__crumb"
              disabled={loadingFiles}
              onClick={() => navigateTo('.')}
            >
              根目录
            </button>
            {segments.map((seg, idx) => {
              /** 面包屑节点对应的相对目录路径。 */
              const targetRel = segments.slice(0, idx + 1).join('/');
              return (
                <span key={targetRel} className="jb-ws-files__crumb-wrap">
                  <span className="jb-ws-files__sep">/</span>
                  <button
                    type="button"
                    className="jb-ws-files__crumb"
                    disabled={loadingFiles}
                    onClick={() => navigateTo(targetRel)}
                  >
                    {seg}
                  </button>
                </span>
              );
            })}
          </div>
        </div>

        {filesError.length > 0 && <antd.Alert type="error" showIcon message={filesError} />}

        {filesTruncated && (
          <antd.Alert
            type="info"
            showIcon
            message="目录条目已达单次展示上限（200 项），仅展示前 200 条安全条目。"
          />
        )}

        {loadingFiles && filesEntries.length === 0 && (
          <div className="jb-pending-card">
            <antd.Spin size="small" />
            <span>正在读取安全相对目录…</span>
          </div>
        )}

        {!loadingFiles && filesError.length === 0 && filesEntries.length === 0 && (
          <div className="jb-empty-hint">当前工作区目录为空（已自动过滤敏感文件与符号链接）。</div>
        )}

        {filesEntries.length > 0 && (
          <div className="jb-ws-files__list" role="list" aria-label="工作区文件列表">
            {filesEntries.map((entry) => {
              /** 当前条目是否为子目录。 */
              const isDir = entry.kind === 'dir';
              if (isDir) {
                return (
                  <button
                    key={entry.relPath}
                    type="button"
                    className="jb-ws-file-row jb-ws-file-row--dir"
                    disabled={loadingFiles}
                    onClick={() => navigateTo(entry.relPath)}
                  >
                    <span className="jb-ws-file-row__main">
                      <antdIcons.FolderOutlined className="jb-ws-file-row__dir-icon" />
                      <span className="jb-ws-file-row__name">{entry.name}/</span>
                    </span>
                    <span className="jb-ws-file-row__meta">目录</span>
                  </button>
                );
              }
              return (
                <div key={entry.relPath} className="jb-ws-file-row">
                  <span className="jb-ws-file-row__main">
                    <antdIcons.FileTextOutlined className="jb-ws-file-row__file-icon" />
                    <span className="jb-ws-file-row__name" title={entry.relPath}>
                      {entry.name}
                    </span>
                  </span>
                  <span className="jb-ws-file-row__meta">
                    {formatUtils.formatFileSize({ bytes: entry.size })}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </antd.Drawer>
  );
}
