/**
 * 积木清单块级原生 Tiptap Markdown 编辑器（TiptapBlockEditor）：
 * - 基于 @tiptap/core + @tiptap/react + @tiptap/starter-kit + @tiptap/markdown + @tiptap/extensions (Placeholder)；
 * - 注册自定义块级 `image` 节点（支持 Markdown 双向解析/序列化 + ReactNodeViewRenderer 鉴权渲染受保护图片）；
 * - 支持粘贴截图（handlePaste）、拖拽图片（handleDrop）与底栏「🖼 插入图片」按钮上传插图；
 * - 停手 3 秒自动回调 `onAutoSave(md)`，按 `Ctrl/Cmd + Enter`（IME 安全）立即保存并退出编辑态。
 */
import * as tiptapCore from '@tiptap/core';
import * as tiptapExtensions from '@tiptap/extensions';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapReact from '@tiptap/react';
import * as tiptapStarterKit from '@tiptap/starter-kit';
import * as React from 'react';
import * as checklistImageMod from './ChecklistImage.tsx';

/** 块内停手自动保存防抖时长（毫秒）。 */
const BLOCK_AUTOSAVE_IDLE_MS = 3_000;

/** 暴露给父组件的块编辑器命令式控制句柄。 */
export interface TiptapBlockEditorHandle {
  readonly getMarkdown: () => string;          /** 提取当前干净 Markdown 文本 */
  readonly flushIfDirty: () => Promise<void>;  /** 如有未保存变更立即刷盘 */
  readonly focus: () => void;                  /** 聚焦编辑器光标至末尾 */
}

/** 块级 Tiptap 编辑器属性契约。 */
export interface TiptapBlockEditorProps {
  readonly blockId: string;                                        /** 当前编辑块 ID */
  readonly initialMarkdown: string;                                /** 初始 Markdown 文本 */
  readonly placeholder?: string;                                   /** 空态占位提示 */
  readonly autoFocus?: boolean;                                    /** 挂载后是否自动聚焦 */
  readonly editorHandleRef?: React.Ref<TiptapBlockEditorHandle>;   /** 供父组件切块/切项前 flush 的句柄 */
  readonly onDirtyChange?: (isDirty: boolean) => void;             /** 脏态变更回调 */
  readonly onAutoSave: (markdownText: string) => Promise<void>;    /** 停手 3s 或显式 flush 保存回调 */
  readonly onFinishEdit: (markdownText: string) => Promise<void>;  /** 完成编辑并退出编辑态回调 */
}

/**
 * 编辑态图片节点视图：通过 ChecklistAuthImage 实时渲染受保护上传图片并支持悬浮删除。
 * @param props Tiptap NodeView 属性。
 * @returns NodeViewWrapper 元素。
 */
function ChecklistImageNodeView(props: tiptapReact.NodeViewProps): React.JSX.Element {
  const rawAttrs = props.node.attrs as { readonly src?: unknown; readonly alt?: unknown };
  let imageSrc = '';
  if (typeof rawAttrs.src === 'string') {
    imageSrc = rawAttrs.src;
  }
  let imageAlt = '';
  if (typeof rawAttrs.alt === 'string') {
    imageAlt = rawAttrs.alt;
  }

  let wrapperClassName = 'chk-tiptap-image-node';
  if (props.selected) {
    wrapperClassName = 'chk-tiptap-image-node is-selected';
  }

  return (
    <tiptapReact.NodeViewWrapper className={wrapperClassName} contentEditable={false}>
      <checklistImageMod.ChecklistAuthImage
        src={imageSrc}
        alt={imageAlt}
        className="chk-tiptap-image"
      />
      <button
        type="button"
        className="chk-tiptap-image-remove"
        title="移除图片"
        aria-label="移除图片"
        onClick={(clickEvent) => {
          clickEvent.stopPropagation();
          props.deleteNode();
        }}
      >
        ×
      </button>
    </tiptapReact.NodeViewWrapper>
  );
}

/** 自定义块级 Markdown 图片节点（支持双向 Markdown 同步与受保护图片实时渲染）。 */
const ChecklistImageNode = tiptapCore.Node.create({
  name: 'image',
  markdownTokenName: 'image',
  group: 'block',
  atom: true,
  draggable: true,
  /** 定义图片节点属性（src/alt/title）。 */
  addAttributes() {
    return {
      src: { default: '' },
      alt: { default: '' },
      title: { default: null },
    };
  },
  /** 从 HTML `<img>` 标签反序列化图片节点。 */
  parseHTML() {
    return [{ tag: 'img[src]' }];
  },
  /** 将图片节点序列化为标准 HTML `<img>` 标签。 */
  renderHTML({ HTMLAttributes }) {
    return ['img', tiptapCore.mergeAttributes(HTMLAttributes)];
  },
  /** 将 Marked `image` token 解析为 ProseMirror 图片节点。 */
  parseMarkdown(token, helpers) {
    let imageSrc = '';
    if (typeof token.href === 'string') {
      imageSrc = token.href.trim();
    }
    let imageAlt = '';
    if (typeof token.text === 'string') {
      imageAlt = token.text;
    }
    let imageTitle: string | null = null;
    if (typeof token.title === 'string' && token.title.length > 0) {
      imageTitle = token.title;
    }
    return helpers.createNode('image', {
      src: imageSrc,
      alt: imageAlt,
      title: imageTitle,
    });
  },
  /** 将 ProseMirror 图片节点序列化为标准 Markdown 图片语法。 */
  renderMarkdown(node) {
    const rawAttrs = (node.attrs ?? {}) as { readonly src?: unknown; readonly alt?: unknown };
    let imageSrc = '';
    if (typeof rawAttrs.src === 'string') {
      imageSrc = rawAttrs.src.trim();
    }
    if (imageSrc.length === 0) return '';

    let imageAlt = '';
    if (typeof rawAttrs.alt === 'string') {
      imageAlt = rawAttrs.alt.replace(/\]/gu, '\\]');
    }
    return `![${imageAlt}](${imageSrc})`;
  },
  /** 绑定 React NodeView，保证编辑态即可见受保护上传图片。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(ChecklistImageNodeView);
  },
});

/**
 * 从 FileList 或 DataTransferItemList 中提取所有受支持的图片 File 对象。
 * @param dataTransfer 剪贴板或拖拽事件的 DataTransfer 对象。
 * @returns 符合白名单的图片文件数组。
 */
function extractSupportedImageFiles(dataTransfer: DataTransfer | null): File[] {
  if (dataTransfer === null) return [];

  const matchedFiles: File[] = [];
  const fileList = dataTransfer.files;
  for (let idx = 0; idx < fileList.length; idx += 1) {
    const candidate = fileList.item(idx);
    if (candidate !== null && checklistImageMod.isSupportedChecklistImageMime(candidate.type)) {
      matchedFiles.push(candidate);
    }
  }
  if (matchedFiles.length > 0) return matchedFiles;

  const itemList = dataTransfer.items;
  for (let idx = 0; idx < itemList.length; idx += 1) {
    const entry = itemList[idx];
    if (entry !== undefined && entry.kind === 'file' && checklistImageMod.isSupportedChecklistImageMime(entry.type)) {
      const extracted = entry.getAsFile();
      if (extracted !== null) {
        matchedFiles.push(extracted);
      }
    }
  }
  return matchedFiles;
}

/**
 * 从 Tiptap 编辑器安全提取干净的 Markdown 文本（优先 `getMarkdown()`，缺省回退 `getText()`）。
 * @param editorInstance Tiptap 编辑器实例。
 * @returns 提取出的 Markdown 字符串。
 */
function extractBlockMarkdown(editorInstance: tiptapReact.Editor | null): string {
  if (editorInstance === null) return '';

  const maybeMarkdownFn = (editorInstance as { readonly getMarkdown?: () => string }).getMarkdown;
  if (typeof maybeMarkdownFn === 'function') return maybeMarkdownFn.call(editorInstance).trimEnd();

  return editorInstance.getText().trimEnd();
}

/**
 * 安全向 Tiptap 编辑器载入 Markdown 文本。
 * @param editorInstance Tiptap 编辑器实例。
 * @param markdownText 目标 Markdown 字符串。
 * @param shouldFocus 是否聚焦至末尾。
 */
function loadMarkdownIntoEditor(
  editorInstance: tiptapReact.Editor | null,
  markdownText: string,
  shouldFocus: boolean,
): void {
  if (editorInstance === null) return;

  if (markdownText.length === 0) {
    editorInstance.commands.clearContent(false);
  }
  if (markdownText.length > 0) {
    editorInstance.commands.setContent(markdownText, { contentType: 'markdown' });
  }
  if (shouldFocus) {
    editorInstance.commands.focus('end');
  }
}

/**
 * 创建 `Ctrl/Cmd + Enter` 快捷键扩展（严守中文输入法 IME 组字安全，不打断选词）。
 * @param onFinishTriggerRef 最新完成编辑回调引用。
 * @param isImeComposing 检测当前是否处于 IME 组字态的函数。
 * @returns Tiptap 扩展对象。
 */
function createModEnterFinishExtension(
  onFinishTriggerRef: React.RefObject<() => void>,
  isImeComposing: () => boolean,
): tiptapReact.Extension {
  return tiptapReact.Extension.create({
    name: 'chkBlockModEnterFinish',
    priority: 1000,
    /** 注册 Ctrl/Cmd + Enter 立即保存并退出编辑态快捷键。 */
    addKeyboardShortcuts() {
      return {
        'Mod-Enter': ({ editor }) => {
          if (isImeComposing() || editor.view.composing) return false;

          onFinishTriggerRef.current();
          return true;
        },
      };
    },
  });
}

/**
 * 积木清单单块原地 Tiptap Markdown 编辑器组件。
 * @param props 块编辑器属性。
 * @returns 编辑器 DOM 容器视图。
 */
export function TiptapBlockEditor(props: TiptapBlockEditorProps): React.JSX.Element {
  const [finishing, setFinishing] = React.useState<boolean>(false);
  const [uploadingImage, setUploadingImage] = React.useState<boolean>(false);
  const [uploadErrorText, setUploadErrorText] = React.useState<string>('');

  const placeholderRef = React.useRef<string>(props.placeholder ?? '输入 Markdown 内容…');
  const onAutoSaveRef = React.useRef<(markdownText: string) => Promise<void>>(props.onAutoSave);
  const onFinishEditRef = React.useRef<(markdownText: string) => Promise<void>>(props.onFinishEdit);
  const onDirtyChangeRef = React.useRef<((isDirty: boolean) => void) | undefined>(props.onDirtyChange);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const editorInstanceRef = React.useRef<tiptapReact.Editor | null>(null);
  const uploadHandlerRef = React.useRef<(files: readonly File[]) => Promise<void>>(async () => undefined);

  const imeComposingRef = React.useRef<boolean>(false);
  const keydownImeRef = React.useRef<boolean>(false);
  const suppressingUpdateRef = React.useRef<boolean>(false);
  const lastSavedMarkdownRef = React.useRef<string>(props.initialMarkdown.trimEnd());
  const latestMarkdownRef = React.useRef<string>(props.initialMarkdown.trimEnd());
  const loadedBlockIdRef = React.useRef<string>('');
  const autosaveTimerRef = React.useRef<number | null>(null);
  const dirtyRef = React.useRef<boolean>(false);
  const finishTriggerRef = React.useRef<() => void>(() => undefined);

  placeholderRef.current = props.placeholder ?? '输入 Markdown 内容…';
  onAutoSaveRef.current = props.onAutoSave;
  onFinishEditRef.current = props.onFinishEdit;
  onDirtyChangeRef.current = props.onDirtyChange;

  /** 清理尚未触发的 3 秒自动保存定时器。 */
  const clearAutosaveTimer = React.useCallback((): void => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  /** 如果当前块存在未落盘修改，立即调用 `onAutoSave` 落盘。 */
  const flushIfDirty = React.useCallback(async (): Promise<void> => {
    clearAutosaveTimer();
    const currentMarkdown = latestMarkdownRef.current;
    if (!dirtyRef.current && currentMarkdown === lastSavedMarkdownRef.current) return;

    dirtyRef.current = false;
    onDirtyChangeRef.current?.(false);
    await onAutoSaveRef.current(currentMarkdown);
    lastSavedMarkdownRef.current = currentMarkdown;
  }, [clearAutosaveTimer]);

  /** 完成编辑：取消防抖并立即保存后退出编辑态。 */
  const handleFinishNow = React.useCallback(async (): Promise<void> => {
    clearAutosaveTimer();
    setFinishing(true);
    dirtyRef.current = false;
    onDirtyChangeRef.current?.(false);
    try {
      const currentMarkdown = latestMarkdownRef.current;
      await onFinishEditRef.current(currentMarkdown);
      lastSavedMarkdownRef.current = currentMarkdown;
    } finally {
      setFinishing(false);
    }
  }, [clearAutosaveTimer]);

  /** 顺序上传一组图片文件并在编辑器当前光标处插入 image 节点。 */
  const handleUploadAndInsertImages = React.useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;

    setUploadingImage(true);
    setUploadErrorText('');
    try {
      for (const imageFile of files) {
        const uploadedResult = await checklistImageMod.uploadChecklistImage(imageFile);
        const activeEditor = editorInstanceRef.current;
        if (activeEditor !== null) {
          activeEditor
            .chain()
            .focus()
            .insertContent({
              type: 'image',
              attrs: {
                src: uploadedResult.url,
                alt: uploadedResult.filename,
              },
            })
            .run();
        }
      }
    } catch (thrownError: unknown) {
      let message = '图片上传失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setUploadErrorText(message);
    } finally {
      setUploadingImage(false);
    }
  }, []);

  uploadHandlerRef.current = handleUploadAndInsertImages;

  finishTriggerRef.current = () => {
    void handleFinishNow();
  };

  const editor = tiptapReact.useEditor({
    extensions: [
      tiptapStarterKit.StarterKit.configure({
        link: { openOnClick: false, autolink: true },
      }),
      ChecklistImageNode,
      tiptapExtensions.Placeholder.configure({
        placeholder: () => placeholderRef.current,
        showOnlyWhenEditable: false,
      }),
      tiptapMarkdown.Markdown,
      createModEnterFinishExtension(
        finishTriggerRef,
        () => imeComposingRef.current || keydownImeRef.current,
      ),
    ],
    editable: true,
    onUpdate: ({ editor: currentEditor }) => {
      if (suppressingUpdateRef.current) return;

      const extractedMarkdown = extractBlockMarkdown(currentEditor);
      latestMarkdownRef.current = extractedMarkdown;
      if (extractedMarkdown === lastSavedMarkdownRef.current) {
        clearAutosaveTimer();
        if (dirtyRef.current) {
          dirtyRef.current = false;
          onDirtyChangeRef.current?.(false);
        }
        return;
      }

      dirtyRef.current = true;
      onDirtyChangeRef.current?.(true);
      clearAutosaveTimer();
      autosaveTimerRef.current = window.setTimeout(() => {
        autosaveTimerRef.current = null;
        void flushIfDirty();
      }, BLOCK_AUTOSAVE_IDLE_MS);
    },
    editorProps: {
      attributes: {
        class: 'chk-tiptap-prose',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': '块内容 Markdown 编辑器',
      },
      handlePaste: (_view, clipboardEvent) => {
        const pastedImages = extractSupportedImageFiles(clipboardEvent.clipboardData);
        if (pastedImages.length === 0) return false;

        clipboardEvent.preventDefault();
        void uploadHandlerRef.current(pastedImages);
        return true;
      },
      handleDrop: (_view, dragEvent, _slice, moved) => {
        if (moved) return false;

        const droppedImages = extractSupportedImageFiles(dragEvent.dataTransfer);
        if (droppedImages.length === 0) return false;

        dragEvent.preventDefault();
        void uploadHandlerRef.current(droppedImages);
        return true;
      },
      handleDOMEvents: {
        compositionstart: () => {
          imeComposingRef.current = true;
          return false;
        },
        compositionend: () => {
          imeComposingRef.current = false;
          keydownImeRef.current = false;
          return false;
        },
        keydown: (_view, domEvent) => {
          keydownImeRef.current = domEvent.isComposing || domEvent.keyCode === 229;
          return false;
        },
      },
    },
  });

  editorInstanceRef.current = editor;

  const [formatTick, setFormatTick] = React.useState<number>(0);

  //M 监听光标选区与文档变更，实时刷新顶部快捷格式按钮的激活高亮状态。
  React.useEffect(() => {
    if (editor === null) return;

    const refreshFormatState = (): void => {
      setFormatTick((prev) => prev + 1);
    };
    editor.on('selectionUpdate', refreshFormatState);
    editor.on('transaction', refreshFormatState);
    return () => {
      editor.off('selectionUpdate', refreshFormatState);
      editor.off('transaction', refreshFormatState);
    };
  }, [editor]);

  //M 仅在编辑器就绪或切换到新 blockId 时灌入初始 Markdown，绝不在输入过程中覆盖光标。
  React.useEffect(() => {
    if (editor === null) return;
    if (loadedBlockIdRef.current === props.blockId) return;

    loadedBlockIdRef.current = props.blockId;
    const normalizedInitial = props.initialMarkdown.trimEnd();
    lastSavedMarkdownRef.current = normalizedInitial;
    latestMarkdownRef.current = normalizedInitial;
    dirtyRef.current = false;
    suppressingUpdateRef.current = true;
    try {
      loadMarkdownIntoEditor(editor, normalizedInitial, props.autoFocus !== false);
    } finally {
      suppressingUpdateRef.current = false;
    }
  }, [editor, props.blockId, props.initialMarkdown, props.autoFocus]);

  //M 组件卸载时释放防抖定时器；若因虚拟列表滚动卸载时尚有未落盘内容，立即静默刷盘防丢字。
  React.useEffect(() => {
    return () => {
      clearAutosaveTimer();
      if (dirtyRef.current && latestMarkdownRef.current !== lastSavedMarkdownRef.current) {
        const pendingMarkdown = latestMarkdownRef.current;
        dirtyRef.current = false;
        lastSavedMarkdownRef.current = pendingMarkdown;
        void onAutoSaveRef.current(pendingMarkdown);
      }
    };
  }, [clearAutosaveTimer]);

  //M 暴露给父组件的同步提取与立即刷盘句柄。
  React.useImperativeHandle(
    props.editorHandleRef,
    () => ({
      getMarkdown: () => {
        if (editor !== null) {
          latestMarkdownRef.current = extractBlockMarkdown(editor);
        }
        return latestMarkdownRef.current;
      },
      flushIfDirty: async () => {
        if (editor !== null) {
          latestMarkdownRef.current = extractBlockMarkdown(editor);
        }
        await flushIfDirty();
      },
      focus: () => {
        editor?.commands.focus('end');
      },
    }),
    [editor, flushIfDirty],
  );

  /** 处理隐藏文件选择框回传的图片文件。 */
  const handleFileInputChange = (changeEvent: React.ChangeEvent<HTMLInputElement>): void => {
    const selectedFiles = changeEvent.target.files;
    if (selectedFiles === null || selectedFiles.length === 0) return;

    const validFiles: File[] = [];
    for (let idx = 0; idx < selectedFiles.length; idx += 1) {
      const picked = selectedFiles.item(idx);
      if (picked !== null) {
        validFiles.push(picked);
      }
    }
    changeEvent.target.value = '';
    if (validFiles.length > 0) {
      void handleUploadAndInsertImages(validFiles);
    }
  };

  let boldBtnClass = 'chk-tiptap-fmt-btn';
  let bulletBtnClass = 'chk-tiptap-fmt-btn';
  let orderedBtnClass = 'chk-tiptap-fmt-btn';
  let headingBtnClass = 'chk-tiptap-fmt-btn';
  if (editor !== null && formatTick >= 0) {
    if (editor.isActive('bold')) {
      boldBtnClass = 'chk-tiptap-fmt-btn is-active';
    }
    if (editor.isActive('bulletList')) {
      bulletBtnClass = 'chk-tiptap-fmt-btn is-active';
    }
    if (editor.isActive('orderedList')) {
      orderedBtnClass = 'chk-tiptap-fmt-btn is-active';
    }
    if (editor.isActive('heading')) {
      headingBtnClass = 'chk-tiptap-fmt-btn is-active';
    }
  }

  return (
    <div className="chk-tiptap-wrap">
      <div className="chk-tiptap-format-bar" role="toolbar" aria-label="快捷文本格式">
        <button
          type="button"
          className={boldBtnClass}
          title="加粗（Ctrl/Cmd+B）"
          onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          onClick={() => {
            editor?.chain().focus().toggleBold().run();
          }}
        >
          <strong>B</strong> 加粗
        </button>
        <button
          type="button"
          className={bulletBtnClass}
          title="无序列表"
          onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          onClick={() => {
            editor?.chain().focus().toggleBulletList().run();
          }}
        >
          • 无序列表
        </button>
        <button
          type="button"
          className={orderedBtnClass}
          title="有序列表"
          onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          onClick={() => {
            editor?.chain().focus().toggleOrderedList().run();
          }}
        >
          1. 有序列表
        </button>
        <button
          type="button"
          className={headingBtnClass}
          title="二级标题"
          onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          onClick={() => {
            editor?.chain().focus().toggleHeading({ level: 2 }).run();
          }}
        >
          H 标题
        </button>
      </div>
      <div className="chk-tiptap-scroll">
        <tiptapReact.EditorContent editor={editor} />
      </div>
      <div className="chk-tiptap-footer">
        <div className="chk-tiptap-footer-left">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="chk-hidden-file-input"
            onChange={handleFileInputChange}
          />
          <button
            type="button"
            className="chk-tiptap-img-btn"
            disabled={uploadingImage || finishing}
            onClick={() => {
              fileInputRef.current?.click();
            }}
          >
            🖼 插入图片
          </button>
          {uploadingImage && <span className="chk-tiptap-upload-status">上传图片中…</span>}
          {!uploadingImage && uploadErrorText.length > 0 && (
            <span className="chk-tiptap-upload-status is-error">{uploadErrorText}</span>
          )}
          {!uploadingImage && uploadErrorText.length === 0 && (
            <span className="chk-tiptap-hint">支持 Markdown / @agr / @@外部AI 派单 · 停手 3 秒自动存 · Ctrl/Cmd+Enter 完成</span>
          )}
        </div>
        <button
          type="button"
          className="chk-tiptap-done-btn"
          disabled={finishing || uploadingImage}
          onClick={() => {
            void handleFinishNow();
          }}
        >
          {finishing && '保存中…'}
          {!finishing && '完成编辑'}
        </button>
      </div>
    </div>
  );
}
