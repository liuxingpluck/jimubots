/**
 * JimuBots #366 本地 JSON 快照导入回放弹窗（apps/stack-doc/SnapshotImportModal.tsx）：
 * 1. 同时支持选择本地 `.json` 文件（`<input type="file" accept=".json,application/json">`）与直接粘贴 JSON 文本；
 * 2. 全程浏览器本地解析校验（≤ 5 MiB + `schemaVersion === 1`），绝不上传服务端；
 * 3. 支持点击遮罩或右上角 `×` 关闭，导入后即刻在主视图渲染离线回放快照。
 */
import * as React from 'react';
import * as stackDocView from './StackDocView.ts';

/** JSON 快照导入弹窗属性。 */
export interface SnapshotImportModalProps {
  readonly importText: string;                              /** 当前粘贴区文本 */
  readonly importError: string;                             /** 校验错误提示文案 */
  readonly onChangeText: (nextVal: string) => void;         /** 粘贴区文本变更回调 */
  readonly onSubmitJson: (rawText: string, sourceLabel: string) => void; /** 提交解析 JSON 回调 */
  readonly onError: (message: string) => void;              /** 文件读取或超限报错回调 */
  readonly onClose: () => void;                             /** 关闭弹窗回调 */
}

/**
 * 渲染居中模态框形式的本地 StackDoc JSON 导入窗口。
 * @param props 弹窗属性。
 * @returns React 元素。
 */
export function SnapshotImportModal(props: SnapshotImportModalProps): React.ReactElement {
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [pickedFileName, setPickedFileName] = React.useState<string>('');

  const handleFileChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
    const file = ev.target.files?.[0];
    if (file === undefined) return;

    setPickedFileName(file.name);
    if (file.size > stackDocView.MAX_IMPORT_BYTES) {
      props.onError('导入文件超过 5 MiB 上限，已拒绝读取');
      ev.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        props.onSubmitJson(reader.result, file.name);
      }
    };
    reader.onerror = () => {
      props.onError('读取本地 JSON 文件失败，请检查文件权限后重试');
    };
    reader.readAsText(file, 'utf-8');
    ev.target.value = '';
  };

  return (
    <div
      className="sd-modal-backdrop"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) {
          props.onClose();
        }
      }}
    >
      <section
        className="sd-modal"
        role="dialog"
        aria-modal="true"
        aria-label="导入 StackDoc JSON 快照"
      >
        <div className="sd-modal-head">
          <div className="sd-modal-title-wrap">
            <h2 className="sd-modal-title">导入 JSON 快照回放</h2>
            <span className="sd-modal-sub">
              仅浏览器本地解析渲染，绝不上传服务端（≤ 5 MiB）
            </span>
          </div>
          <button
            type="button"
            className="sd-inspector-close"
            aria-label="关闭导入弹窗"
            title="关闭 (Esc)"
            onClick={props.onClose}
          >
            ×
          </button>
        </div>

        <div className="sd-modal-body">
          <div className="sd-import-file-box">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="sd-file-input-hidden"
              aria-label="选择本地 JSON 快照文件"
              onChange={handleFileChange}
            />
            <button
              type="button"
              className="sd-btn sd-btn-primary"
              onClick={() => fileInputRef.current?.click()}
            >
              📂 选择本地 .json 文件
            </button>
            <span className="sd-import-file-hint sd-mono">
              {pickedFileName.length > 0
                ? pickedFileName
                : '支持之前导出的 jimubots-stackdoc-*.json'}
            </span>
          </div>

          <label className="sd-popover-field">
            <span>或直接粘贴包含 schemaVersion: 1 的 StackDocBundle JSON</span>
            <textarea
              className="sd-import-textarea sd-mono"
              placeholder='{"meta":{"schemaVersion":1,...},"chains":[...]}'
              value={props.importText}
              onChange={(ev) => props.onChangeText(ev.target.value)}
            />
          </label>

          {props.importError.length > 0 && (
            <div className="sd-warn-pill" role="alert">
              {props.importError}
            </div>
          )}
        </div>

        <div className="sd-modal-foot">
          <button type="button" className="sd-btn" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="sd-btn sd-btn-primary"
            disabled={props.importText.trim().length === 0}
            onClick={() => props.onSubmitJson(props.importText, '粘贴 JSON')}
          >
            解析并本地渲染
          </button>
        </div>
      </section>
    </div>
  );
}
