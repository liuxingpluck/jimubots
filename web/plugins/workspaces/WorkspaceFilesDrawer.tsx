/**
 * 积木 AI 工作区安全相对文件浏览器抽屉组件：
 * 展示受控过滤后的目录与文件清单，支持逐级下钻与返回上级，严禁出现任何宿主机绝对路径。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';

/**
 * 格式化文件字节数为易读尺寸标签。
 * @param input 字节数。
 * @returns 易读尺寸字符串。
 */
function formatFileSize(input: { readonly bytes: number }): string {
  if (input.bytes < 1024) return `${String(input.bytes)} B`;

  const kb = input.bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;

  return `${(kb / 1024).toFixed(2)} MB`;
}

/**
 * 渲染右侧「工作区文件」抽屉。
 * @returns 工作区文件抽屉 JSX 元素。
 */
export function WorkspaceFilesDrawer(): react.JSX.Element {
  const open = workspaceStoreMod.useWorkspaceStore((state) => state.filesDrawerOpen);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const filesPath = workspaceStoreMod.useWorkspaceStore((state) => state.filesPath);
  const filesEntries = workspaceStoreMod.useWorkspaceStore((state) => state.filesEntries);
  const filesTruncated = workspaceStoreMod.useWorkspaceStore((state) => state.filesTruncated);
  const loadingFiles = workspaceStoreMod.useWorkspaceStore((state) => state.loadingFiles);
  const filesError = workspaceStoreMod.useWorkspaceStore((state) => state.filesError);
  const closeFilesDrawer = workspaceStoreMod.useWorkspaceStore((state) => state.closeFilesDrawer);
  const loadWorkspaceFiles = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceFiles);

  const selectedWs = react.useMemo(() => {
    return workspaces.find((item) => item.id === selectedWorkspaceId);
  }, [workspaces, selectedWorkspaceId]);

  let wsTitle = selectedWorkspaceId;
  if (selectedWs !== undefined) {
    wsTitle = selectedWs.name;
  }

  const segments = react.useMemo(() => {
    if (filesPath === '.' || filesPath.trim().length === 0) return [];

    return filesPath.split('/').filter((seg) => seg.length > 0);
  }, [filesPath]);

  const navigateTo = (subPath: string): void => {
    if (selectedWorkspaceId.length === 0 || loadingFiles) return;

    void loadWorkspaceFiles({ workspaceId: selectedWorkspaceId, subPath, silent: false });
  };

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
          <antdIcons.FolderOpenOutlined style={{ color: 'var(--jb-cyan)' }} />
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
                  <span className="jb-ws-file-row__meta">{formatFileSize({ bytes: entry.size })}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </antd.Drawer>
  );
}
