/**
 * 积木 AI 独立手机端触控友好 TipTap 富文本编辑器主组件：
 * 1. 基于 Markdown 双向同步（value <-> onChange），内置单行横滑工具栏与所见即所得/源码切换；
 * 2. 支持相册选图/拍照传图、选文件挂附件、剪贴板粘贴图片与拖拽文件自动上传插入；
 * 3. 内置 MobileImagePreviewModal 支持在编辑状态下点触放大查看已上传图片；
 * 4. 挂载方：MobileChecklistDetailPage.tsx、MobileChecklistBlockList.tsx、
 *           MobileChecklistCreateModal.tsx、MobileComposerAttachments.tsx。
 */
import * as antd from 'antd';
import * as tiptapReact from '@tiptap/react';
import * as react from 'react';
import * as attachmentApi from '../core/AttachmentApi.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as imagePreviewModal from './MobileImagePreviewModal.tsx';
import * as richExtensions from './MobileRichTextExtensions.ts';
import * as richToolbar from './MobileRichTextToolbar.tsx';

/** 手机端触控 TipTap 富文本编辑器属性契约。 */
export interface MobileRichTextEditorProps {
  /** 受控 Markdown 原文字符串。 */
  readonly value: string;
  /** 文档内容变化回调（回传最新 Markdown 字符串）。 */
  readonly onChange: (nextMarkdown: string) => void;
  /** 编辑容器整体失焦回调（用于自动保存草稿）。 */
  readonly onBlur?: () => void;
  /** 空内容占位提示文本。 */
  readonly placeholder?: string;
  /** 是否禁用编辑与上传交互。 */
  readonly disabled?: boolean;
  /** 是否启用紧凑高度模式（适合记录块、弹窗与聊天输入区）。 */
  readonly compact?: boolean;
  /** 可选自定义编辑区域最小高度（像素）。 */
  readonly minHeight?: number;
  /** 可选自定义编辑区域最大高度（像素）。 */
  readonly maxHeight?: number;
  /** 可选组件挂载后自动聚焦编辑器。 */
  readonly autoFocus?: boolean;
}

/**
 * 从剪贴板 DataTransfer 中提取所有图片或附件 File 对象列表。
 * @param dataTransfer 粘贴或拖拽事件的 DataTransfer 实例。
 * @returns 提取到的去重 File 对象数组。
 */
function extractTransferFiles(dataTransfer: DataTransfer | null): File[] {
  if (dataTransfer === null) return [];

  const files: File[] = [];
  if (dataTransfer.files !== undefined && dataTransfer.files.length > 0) {
    for (const file of Array.from(dataTransfer.files)) {
      files.push(file);
    }
    return files;
  }

  if (dataTransfer.items !== undefined) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file') {
        const picked = item.getAsFile();
        if (picked !== null) {
          files.push(picked);
        }
      }
    }
  }
  return files;
}

/**
 * 渲染手机端触控 TipTap 富文本编辑器（含单行横滑工具栏、源码切换与图片/附件实时上传）。
 * 挂载方：MobileChecklistDetailPage.tsx、MobileChecklistBlockList.tsx、MobileComposerAttachments.tsx。
 * @param props 受控 Markdown 值、变化回调、紧凑模式与占位配置。
 * @returns 富文本编辑器容器 JSX 元素。
 */
export function MobileRichTextEditor(props: MobileRichTextEditorProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护编辑器状态、上传计数、源码切换与外部受控值防回环引用
  //==========================================================
  const [sourceMode, setSourceMode] = react.useState<boolean>(false);
  const [uploadingCount, setUploadingCount] = react.useState<number>(0);
  const [previewTarget, setPreviewTarget] = react.useState<richExtensions.RichTextImagePreviewPayload | null>(null);

  const lastSyncedMdRef = react.useRef<string>(props.value);
  const latestValueRef = react.useRef<string>(props.value);
  const onChangeRef = react.useRef<(nextMd: string) => void>(props.onChange);
  const sourceModeRef = react.useRef<boolean>(sourceMode);
  const disabledRef = react.useRef<boolean>(props.disabled === true);
  const editorRef = react.useRef<tiptapReact.Editor | null>(null);

  latestValueRef.current = props.value;
  onChangeRef.current = props.onChange;
  sourceModeRef.current = sourceMode;
  disabledRef.current = props.disabled === true;

  let placeholderText = '输入内容（支持富文本格式、📷 传图与 📎 挂附件）…';
  if (props.placeholder !== undefined && props.placeholder.trim().length > 0) {
    placeholderText = props.placeholder.trim();
  }

  const extensions = react.useMemo(() => {
    return richExtensions.buildMobileRichTextExtensions({
      placeholder: placeholderText,
      onPreviewImage: (payload) => setPreviewTarget(payload),
    });
  }, [placeholderText]);

  //==========================================================
  //  2. 定义附件上传与 TipTap/源码模式统一插入逻辑
  //==========================================================
  const handleUploadFiles = react.useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (files.length === 0 || disabledRef.current) return;

      setUploadingCount((prev) => prev + files.length);
      try {
        for (const file of files) {
          try {
            const uploaded = await attachmentApi.uploadMobileAttachment({ file });
            const activeEd = editorRef.current;

            if (!sourceModeRef.current && activeEd !== null && !activeEd.isDestroyed) {
              if (uploaded.isImage) {
                activeEd
                  .chain()
                  .focus()
                  .insertContent({
                    type: 'image',
                    attrs: { src: uploaded.url, alt: uploaded.fileName, title: null },
                  })
                  .run();
              }
              if (!uploaded.isImage) {
                const sizeLabel = `${String(Math.max(1, Math.round(uploaded.size / 1024)))} KB`;
                const parsed = attachmentApi.parseAttachmentLink({
                  rawHref: uploaded.url,
                  labelText: attachmentApi.formatAttachmentMarkdown({ attachment: uploaded }),
                });
                let resolvedSize = sizeLabel;
                if (parsed.sizeLabel.length > 0) {
                  resolvedSize = parsed.sizeLabel;
                }
                activeEd
                  .chain()
                  .focus()
                  .insertContent({
                    type: 'attachment',
                    attrs: {
                      href: uploaded.url,
                      fileName: uploaded.fileName,
                      sizeLabel: resolvedSize,
                    },
                  })
                  .run();
              }
              continue;
            }

            const snippet = attachmentApi.formatAttachmentMarkdown({ attachment: uploaded });
            const prevMd = latestValueRef.current.trimEnd();
            let nextMd = snippet;
            if (prevMd.length > 0) {
              nextMd = `${prevMd}\n\n${snippet}`;
            }
            lastSyncedMdRef.current = nextMd;
            latestValueRef.current = nextMd;
            onChangeRef.current(nextMd);
          } catch (err: unknown) {
            void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
          }
        }
      } finally {
        setUploadingCount((prev) => Math.max(0, prev - files.length));
      }
    },
    [antdMsg],
  );

  //==========================================================
  //  3. 创建 TipTap Editor 实例并同步受控 Markdown 与粘贴/拖拽事件
  //==========================================================
  const editor = tiptapReact.useEditor(
    {
      extensions,
      content: props.value,
      contentType: 'markdown',
      editable: props.disabled !== true,
      autofocus: props.autoFocus === true,
      editorProps: {
        attributes: {
          class: 'jb-m-rte__prosemirror',
        },
        handlePaste: (_view, event) => {
          const files = extractTransferFiles(event.clipboardData);
          if (files.length === 0) return false;

          event.preventDefault();
          void handleUploadFiles(files);
          return true;
        },
        handleDrop: (_view, event) => {
          const files = extractTransferFiles(event.dataTransfer);
          if (files.length === 0) return false;

          event.preventDefault();
          void handleUploadFiles(files);
          return true;
        },
      },
      onUpdate: ({ editor: curEditor }) => {
        const nextMd = curEditor.getMarkdown();
        lastSyncedMdRef.current = nextMd;
        latestValueRef.current = nextMd;
        onChangeRef.current(nextMd);
      },
    },
    [extensions],
  );
  editorRef.current = editor;

  react.useEffect(() => {
    if (editor === null || editor.isDestroyed) return;

    const shouldEditable = props.disabled !== true;
    if (editor.isEditable !== shouldEditable) {
      editor.setEditable(shouldEditable, false);
    }
  }, [editor, props.disabled]);

  react.useEffect(() => {
    if (editor === null || editor.isDestroyed) return;
    if (props.value === lastSyncedMdRef.current) return;

    lastSyncedMdRef.current = props.value;
    editor.commands.setContent(props.value, { contentType: 'markdown', emitUpdate: false });
  }, [editor, props.value]);

  const handleToggleSourceMode = (): void => {
    if (sourceMode && editor !== null && !editor.isDestroyed) {
      lastSyncedMdRef.current = props.value;
      editor.commands.setContent(props.value, { contentType: 'markdown', emitUpdate: false });
    }
    setSourceMode((prev) => !prev);
  };

  const handleContainerBlur = (ev: react.FocusEvent<HTMLDivElement>): void => {
    if (props.onBlur === undefined) return;

    const nextTarget = ev.relatedTarget as Node | null;
    if (nextTarget !== null && ev.currentTarget.contains(nextTarget)) return;

    props.onBlur();
  };

  let rootClass = 'jb-m-rte';
  if (props.compact === true) {
    rootClass += ' is-compact';
  }
  if (props.disabled === true) {
    rootClass += ' is-disabled';
  }

  const bodyStyle: react.CSSProperties = {};
  if (props.minHeight !== undefined && props.minHeight > 0) {
    bodyStyle.minHeight = `${String(props.minHeight)}px`;
  }
  if (props.maxHeight !== undefined && props.maxHeight > 0) {
    bodyStyle.maxHeight = `${String(props.maxHeight)}px`;
  }

  let modalSrc = '';
  let modalDl = '';
  let modalAlt = '';
  if (previewTarget !== null) {
    modalSrc = previewTarget.src;
    modalDl = previewTarget.downloadHref;
    modalAlt = previewTarget.alt;
  }

  let sourceMinRows = 5;
  if (props.compact === true) {
    sourceMinRows = 3;
  }

  return (
    <div className={rootClass} onBlur={handleContainerBlur}>
      <richToolbar.MobileRichTextToolbar
        editor={editor}
        sourceMode={sourceMode}
        disabled={props.disabled === true}
        uploading={uploadingCount > 0}
        onToggleSourceMode={handleToggleSourceMode}
        onUploadFiles={(files) => void handleUploadFiles(files)}
      />

      {uploadingCount > 0 && (
        <div className="jb-m-rte__uploading" role="status">
          <antd.Spin size="small" />
          <span>正在上传 {String(uploadingCount)} 个附件…</span>
        </div>
      )}

      {!sourceMode && (
        <div className="jb-m-rte__body" style={bodyStyle}>
          <tiptapReact.EditorContent editor={editor} />
        </div>
      )}

      {sourceMode && (
        <div className="jb-m-rte__source" style={bodyStyle}>
          <antd.Input.TextArea
            disabled={props.disabled === true}
            autoSize={{ minRows: sourceMinRows, maxRows: 12 }}
            value={props.value}
            placeholder={placeholderText}
            onChange={(ev) => {
              const nextVal = ev.target.value;
              lastSyncedMdRef.current = nextVal;
              latestValueRef.current = nextVal;
              props.onChange(nextVal);
            }}
            onPaste={(ev) => {
              const files = extractTransferFiles(ev.clipboardData);
              if (files.length === 0) return;

              ev.preventDefault();
              void handleUploadFiles(files);
            }}
          />
        </div>
      )}

      <imagePreviewModal.MobileImagePreviewModal
        open={previewTarget !== null}
        imageUrl={modalSrc}
        downloadUrl={modalDl}
        altText={modalAlt}
        onClose={() => setPreviewTarget(null)}
      />
    </div>
  );
}
