/**
 * 积木 AI 全站通用 TipTap 富文本编辑器组件（RichTextEditor）：
 * 1. 基于 TipTap 3 + @tiptap/markdown v3 实现所见即所得与 Markdown 源码一键切换与无损双向同步；
 * 2. 支持粘贴截图（Ctrl+V）与拖拽任意图片/文件自动调用 AttachmentApi 上传并插入 ImageNode / AttachmentNode；
 * 3. 内置高清大图灯箱预览、Ctrl+Enter 快捷提交钩子与 dark-tech / light 双主题无缝适配；
 * 4. 调用方：ChecklistDetailPane.tsx、ChecklistBlockList.tsx、ChatComposerAttachments.tsx。
 */
import * as antd from 'antd';
import * as tiptapReact from '@tiptap/react';
import * as react from 'react';
import * as attachmentApi from '../core/AttachmentApi.ts';
import type * as types from '../types/Types.ts';
import * as deepLinkUtils from '../utils/DeepLinkUtils.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as richTextExtensions from './RichTextExtensions.ts';
import * as richTextToolbar from './RichTextToolbar.tsx';

/** 通用 TipTap 富文本编辑器属性契约。 */
export interface RichTextEditorProps {
  /** 外部受控 Markdown 文本值。 */
  readonly value: string;
  /** 内容变更时回传最新 Markdown 文本。 */
  readonly onChange: (nextMarkdown: string) => void;
  /** 空编辑器占位提示文案。 */
  readonly placeholder?: string;
  /** 是否启用紧凑工具栏与较矮高度（用于记录块与聊天框）。 */
  readonly compact?: boolean;
  /** 是否处于禁用不可编辑态。 */
  readonly disabled?: boolean;
  /** 可选失焦回调（用于自动保存场景）。 */
  readonly onBlur?: () => void;
  /** 可选 Ctrl+Enter / Cmd+Enter 快捷保存或发送回调。 */
  readonly onSubmitShortcut?: () => void;
  /** 无障碍区域名称。 */
  readonly ariaLabel?: string;
  /** 编辑区最小高度（像素，默认常规 160 / 紧凑 84）。 */
  readonly minHeightPx?: number;
}

/**
 * 从原生剪贴板 DataTransfer 中提取文件列表（优先提取 files，其次扫描 items）。
 * @param data 剪贴板或拖拽 DataTransfer 对象。
 * @returns 规范化后的浏览器 File 数组。
 */
export function extractDataTransferFiles(data: DataTransfer | null): readonly File[] {
  if (data === null) return [];

  const result: File[] = [];
  if (data.files.length > 0) {
    for (let idx = 0; idx < data.files.length; idx += 1) {
      const f = data.files.item(idx);
      if (f !== null) {
        result.push(f);
      }
    }
    return result;
  }

  for (let idx = 0; idx < data.items.length; idx += 1) {
    const item = data.items[idx];
    if (item !== undefined && item.kind === 'file') {
      const f = item.getAsFile();
      if (f !== null) {
        result.push(f);
      }
    }
  }
  return result;
}

/**
 * 将已上传附件数组转换为 TipTap 可插入的 JSON 节点片段数组。
 * @param attachments 上传成功返回的附件列表。
 * @returns TipTap JSONContent 节点列表（图片为 image，其余为 attachment + 空格）。
 */
function buildInsertNodesFromAttachments(
  attachments: readonly types.UploadedAttachment[],
): Array<Record<string, unknown>> {
  const nodes: Array<Record<string, unknown>> = [];
  for (const att of attachments) {
    if (att.isImage) {
      nodes.push({
        type: 'image',
        attrs: {
          src: att.url,
          alt: att.fileName,
          title: null,
        },
      });
      continue;
    }
    const sizeLabel = `${Math.max(0, att.size)} B`;
    let formattedSize = sizeLabel;
    if (att.size >= 1024 && att.size < 1024 * 1024) {
      formattedSize = `${(att.size / 1024).toFixed(1)} KB`;
    }
    if (att.size >= 1024 * 1024) {
      formattedSize = `${(att.size / (1024 * 1024)).toFixed(2)} MB`;
    }
    nodes.push({
      type: 'attachment',
      attrs: {
        href: att.url,
        fileName: att.fileName,
        sizeLabel: formattedSize,
      },
    });
    nodes.push({ type: 'text', text: ' ' });
  }
  return nodes;
}

/**
 * 渲染支持所见即所得、Markdown 源码切换、粘贴发图与拖拽附件上传的 TipTap 富文本编辑器。
 * 调用方：ChecklistDetailPane.tsx、ChecklistBlockList.tsx、ChatComposerAttachments.tsx。
 * @param props 受控 Markdown 值、变更回调、紧凑开关与快捷键钩子。
 * @returns 富文本编辑器容器 JSX 元素。
 */
export function RichTextEditor(props: RichTextEditorProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护编辑模式、上传状态、拖拽态与灯箱图片目标
  //==========================================================
  /** 当前编辑模式（所见即所得 wysiwyg / Markdown 源码 source）。 */
  const [mode, setMode] = react.useState<'wysiwyg' | 'source'>('wysiwyg');
  /** 是否有附件正在上传中。 */
  const [uploading, setUploading] = react.useState<boolean>(false);
  /** 当前是否有文件拖拽悬停在编辑区上方。 */
  const [dragOver, setDragOver] = react.useState<boolean>(false);
  /** 编辑器内点击图片打开的灯箱目标。 */
  const [lightboxTarget, setLightboxTarget] = react.useState<
    attachmentLightbox.LightboxImageTarget | undefined
  >(undefined);

  /** 最新外部 props 值与回调引用，彻底避免 ProseMirror 回调闭包过期。 */
  const valueRef = react.useRef<string>(props.value);
  valueRef.current = props.value;
  const onChangeRef = react.useRef<(next: string) => void>(props.onChange);
  onChangeRef.current = props.onChange;
  const onBlurRef = react.useRef<(() => void) | undefined>(props.onBlur);
  onBlurRef.current = props.onBlur;
  const onSubmitRef = react.useRef<(() => void) | undefined>(props.onSubmitShortcut);
  onSubmitRef.current = props.onSubmitShortcut;
  const modeRef = react.useRef<'wysiwyg' | 'source'>(mode);
  modeRef.current = mode;
  /** 最近一次由编辑器主动对外派发的 Markdown 文本（防外部回流游标跳动）。 */
  const lastEmittedRef = react.useRef<string>(props.value);
  /** 拖拽进出计数器（避免子元素触发 dragleave 闪烁）。 */
  const dragDepthRef = react.useRef<number>(0);

  let placeholderText = '输入内容（支持标题、列表、代码块、Ctrl+V 贴图或拖拽附件）…';
  if (props.placeholder !== undefined && props.placeholder.trim().length > 0) {
    placeholderText = props.placeholder;
  }

  //==========================================================
  //  2. 装配 TipTap 扩展集、上传插入管线与 ProseMirror 实例
  //==========================================================
  const extensions = react.useMemo(() => {
    return richTextExtensions.buildRichTextExtensions({
      placeholder: placeholderText,
      onOpenImage: (target) => setLightboxTarget(target),
    });
  }, [placeholderText]);

  const editorRef = react.useRef<tiptapReact.Editor | null>(null);

  /** 批量上传文件并按当前编辑模式插入对应节点或 Markdown 片段。 */
  const uploadAndInsertFiles = react.useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (files.length === 0 || props.disabled === true) return;

      setUploading(true);
      const uploaded: types.UploadedAttachment[] = [];
      try {
        for (const file of files) {
          const att = await attachmentApi.uploadAttachmentFile({ file });
          uploaded.push(att);
        }
      } catch (err: unknown) {
        void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
      } finally {
        setUploading(false);
      }
      if (uploaded.length === 0) return;

      if (modeRef.current === 'source') {
        const snippets = uploaded.map((att) => attachmentApi.formatAttachmentMarkdown({ attachment: att }));
        const joined = snippets.join('\n');
        let nextText = joined;
        if (valueRef.current.trim().length > 0) {
          nextText = `${valueRef.current.replace(/\s+$/u, '')}\n\n${joined}`;
        }
        lastEmittedRef.current = nextText;
        onChangeRef.current(nextText);
        return;
      }

      const activeEditor = editorRef.current;
      if (activeEditor === null) return;

      const insertNodes = buildInsertNodesFromAttachments(uploaded);
      activeEditor.chain().focus().insertContent(insertNodes).run();
    },
    [antdMsg, props.disabled],
  );

  const uploadFnRef = react.useRef<(files: readonly File[]) => Promise<void>>(uploadAndInsertFiles);
  uploadFnRef.current = uploadAndInsertFiles;

  const editor = tiptapReact.useEditor(
    {
      extensions,
      content: props.value,
      contentType: 'markdown',
      editable: props.disabled !== true,
      immediatelyRender: true,
      onUpdate: ({ editor: activeEd }) => {
        const nextMd = activeEd.getMarkdown();
        lastEmittedRef.current = nextMd;
        onChangeRef.current(nextMd);
      },
      onBlur: () => {
        if (onBlurRef.current !== undefined) {
          onBlurRef.current();
        }
      },
      editorProps: {
        handleKeyDown: (_view, event) => {
          if (
            onSubmitRef.current !== undefined
            && (event.ctrlKey || event.metaKey)
            && event.key === 'Enter'
            && !event.isComposing
          ) {
            event.preventDefault();
            onSubmitRef.current();
            return true;
          }
          return false;
        },
        handlePaste: (_view, event) => {
          const files = extractDataTransferFiles(event.clipboardData);
          const imageFiles = files.filter((f) => attachmentApi.isImageFile({ file: f }));
          if (imageFiles.length === 0) return false;

          event.preventDefault();
          void uploadFnRef.current(imageFiles);
          return true;
        },
        handleDrop: (_view, event) => {
          const files = extractDataTransferFiles(event.dataTransfer);
          if (files.length === 0) return false;

          event.preventDefault();
          dragDepthRef.current = 0;
          setDragOver(false);
          void uploadFnRef.current(files);
          return true;
        },
      },
    },
    [extensions],
  );
  editorRef.current = editor;

  //==========================================================
  //  3. 同步禁用态、外部 Markdown 变更与所见即所得/源码模式切换
  //==========================================================
  react.useEffect(() => {
    if (editor === null) return;

    editor.setEditable(props.disabled !== true);
  }, [editor, props.disabled]);

  react.useEffect(() => {
    if (editor === null || mode !== 'wysiwyg') return;
    if (props.value === lastEmittedRef.current) return;

    const currentMd = editor.getMarkdown();
    if (props.value !== currentMd) {
      editor.commands.setContent(props.value, { contentType: 'markdown', emitUpdate: false });
    }
    lastEmittedRef.current = props.value;
  }, [editor, props.value, mode]);

  const handleToggleMode = (): void => {
    if (mode === 'wysiwyg') {
      if (editor !== null) {
        const latestMd = editor.getMarkdown();
        lastEmittedRef.current = latestMd;
        if (latestMd !== props.value) {
          props.onChange(latestMd);
        }
      }
      setMode('source');
      return;
    }

    if (editor !== null) {
      editor.commands.setContent(props.value, { contentType: 'markdown', emitUpdate: false });
      lastEmittedRef.current = props.value;
    }
    setMode('wysiwyg');
  };

  //==========================================================
  //  4. 渲染外层拖拽上传容器、工具栏、可视化/源码双视图与灯箱
  //==========================================================
  let resolvedMinH = 164;
  if (props.compact === true) {
    resolvedMinH = 84;
  }
  if (props.minHeightPx !== undefined && props.minHeightPx > 0) {
    resolvedMinH = props.minHeightPx;
  }

  let ariaLabelText = '富文本编辑器';
  if (props.ariaLabel !== undefined && props.ariaLabel.trim().length > 0) {
    ariaLabelText = props.ariaLabel;
  }

  let sourceMinRows = 6;
  if (props.compact === true) {
    sourceMinRows = 3;
  }

  return (
    <div
      className="jb-rt-editor"
      data-compact={props.compact === true}
      data-disabled={props.disabled === true}
      data-drag-over={dragOver}
      aria-label={ariaLabelText}
      onDragEnter={(ev) => {
        if (props.disabled === true) return;

        if (ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
          dragDepthRef.current += 1;
          setDragOver(true);
        }
      }}
      onDragOver={(ev) => {
        if (props.disabled === true) return;

        if (ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
        }
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) {
          setDragOver(false);
        }
      }}
      onDrop={(ev) => {
        if (mode !== 'source' || props.disabled === true) return;

        const files = extractDataTransferFiles(ev.dataTransfer);
        if (files.length === 0) return;

        ev.preventDefault();
        dragDepthRef.current = 0;
        setDragOver(false);
        void uploadAndInsertFiles(files);
      }}
    >
      <richTextToolbar.RichTextToolbar
        editor={editor}
        mode={mode}
        compact={props.compact}
        disabled={props.disabled}
        uploading={uploading}
        onToggleMode={handleToggleMode}
        onPickFiles={(files) => void uploadAndInsertFiles(files)}
      />

      {dragOver && (
        <div className="jb-rt-drop-overlay" aria-hidden="true">
          <span>松开即可上传图片或附件</span>
        </div>
      )}

      {mode === 'wysiwyg' && (
        <div
          className="jb-rt-editor__surface"
          style={{ minHeight: resolvedMinH }}
          onClick={(ev) => {
            if (ev.target instanceof HTMLElement) {
              const anchor = ev.target.closest('a[href]:not([data-jb-attachment])');
              if (anchor instanceof HTMLAnchorElement) {
                const rawHref = anchor.getAttribute('href') ?? '';
                if (deepLinkUtils.tryNavigateInternalDeepLink(rawHref)) {
                  ev.preventDefault();
                  ev.stopPropagation();
                  return;
                }
              }
            }
            if (editor !== null && props.disabled !== true && !editor.isFocused) {
              editor.chain().focus().run();
            }
          }}
        >
          <tiptapReact.EditorContent editor={editor} />
        </div>
      )}

      {mode === 'source' && (
        <div className="jb-rt-editor__source">
          <antd.Input.TextArea
            disabled={props.disabled}
            value={props.value}
            autoSize={{ minRows: sourceMinRows, maxRows: 16 }}
            placeholder={placeholderText}
            onChange={(ev) => {
              lastEmittedRef.current = ev.target.value;
              props.onChange(ev.target.value);
            }}
            onBlur={props.onBlur}
            onPaste={(ev) => {
              const files = extractDataTransferFiles(ev.clipboardData);
              const imageFiles = files.filter((f) => attachmentApi.isImageFile({ file: f }));
              if (imageFiles.length === 0) return;

              ev.preventDefault();
              void uploadAndInsertFiles(imageFiles);
            }}
            onKeyDown={(ev) => {
              if (
                props.onSubmitShortcut !== undefined
                && (ev.ctrlKey || ev.metaKey)
                && ev.key === 'Enter'
                && !ev.nativeEvent.isComposing
              ) {
                ev.preventDefault();
                props.onSubmitShortcut();
              }
            }}
          />
        </div>
      )}

      <attachmentLightbox.AttachmentLightbox
        target={lightboxTarget}
        onClose={() => setLightboxTarget(undefined)}
      />
    </div>
  );
}
