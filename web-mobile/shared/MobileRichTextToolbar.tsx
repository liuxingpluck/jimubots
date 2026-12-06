/**
 * 积木 AI 独立手机端 TipTap 富文本单行横滑触控工具栏组件：
 * 1. 严格控制为单行横向滑动条，适配 390px 竖屏零横向溢出：
 *    H2/H3、加粗/斜体/删除线/行内代码、无序/有序列表、引用/代码块、传图、挂附件、撤销/重做与源码切换；
 * 2. 挂载方：web-mobile/shared/MobileRichTextEditor.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as tiptapReact from '@tiptap/react';
import * as react from 'react';

/** 手机端富文本工具栏组件属性契约。 */
export interface MobileRichTextToolbarProps {
  /** 当前 TipTap 编辑器实例（源码模式或未就绪时可能为 null）。 */
  readonly editor: tiptapReact.Editor | null;
  /** 当前是否处于纯 Markdown 源码编辑模式。 */
  readonly sourceMode: boolean;
  /** 是否禁用全部编辑操作。 */
  readonly disabled: boolean;
  /** 是否正在上传图片或附件文件。 */
  readonly uploading: boolean;
  /** 切换所见即所得 / 源码模式回调。 */
  readonly onToggleSourceMode: () => void;
  /** 触发选择并上传图片/任意文件回调。 */
  readonly onUploadFiles: (files: readonly File[]) => void;
}

/**
 * 渲染单行横滑触控工具栏按钮（内聚防失去焦点的 onMouseDown 拦截）。
 * @param props 按钮标题、激活态、禁用态、点击动作及子内容。
 * @returns 工具栏单个触控按钮 JSX 元素。
 */
function ToolbarBtn(props: {
  /** 无障碍朗读与悬停提示名称。 */
  readonly label: string;
  /** 当前格式是否命中激活状态。 */
  readonly active?: boolean;
  /** 是否禁用该按钮。 */
  readonly disabled?: boolean;
  /** 点击执行命令回调。 */
  readonly onAction: () => void;
  /** 按钮图标或短标签。 */
  readonly children: react.ReactNode;
}): react.JSX.Element {
  let cls = 'jb-m-rte-toolbar__btn';
  if (props.active === true) {
    cls += ' is-active';
  }
  return (
    <button
      type="button"
      className={cls}
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.active === true}
      disabled={props.disabled === true}
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        props.onAction();
      }}
    >
      {props.children}
    </button>
  );
}

/**
 * 渲染手机端单行横滑触控 TipTap 工具栏。
 * 挂载方：web-mobile/shared/MobileRichTextEditor.tsx。
 * @param props 编辑器实例、源码态、上传态与触发回调。
 * @returns 单行横滑工具栏 JSX 元素。
 */
export function MobileRichTextToolbar(props: MobileRichTextToolbarProps): react.JSX.Element {
  const imageInputRef = react.useRef<HTMLInputElement | null>(null);
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);

  const editor = props.editor;
  const richDisabled = props.disabled || props.sourceMode || editor === null;
  const uploadDisabled = props.disabled || props.uploading;

  const activeSnap = tiptapReact.useEditorState({
    editor,
    selector: (ctx) => {
      const ed = ctx.editor;
      if (ed === null) {
        return {
          h2: false,
          h3: false,
          bold: false,
          italic: false,
          strike: false,
          code: false,
          bulletList: false,
          orderedList: false,
          blockquote: false,
          codeBlock: false,
          canUndo: false,
          canRedo: false,
        };
      }
      return {
        h2: ed.isActive('heading', { level: 2 }),
        h3: ed.isActive('heading', { level: 3 }),
        bold: ed.isActive('bold'),
        italic: ed.isActive('italic'),
        strike: ed.isActive('strike'),
        code: ed.isActive('code'),
        bulletList: ed.isActive('bulletList'),
        orderedList: ed.isActive('orderedList'),
        blockquote: ed.isActive('blockquote'),
        codeBlock: ed.isActive('codeBlock'),
        canUndo: ed.can().undo(),
        canRedo: ed.can().redo(),
      };
    },
  });

  const handleFilePicked = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const fileList = ev.target.files;
    if (fileList !== null && fileList.length > 0) {
      props.onUploadFiles(Array.from(fileList));
    }
    ev.target.value = '';
  };

  let isH2 = false;
  let isH3 = false;
  let isBold = false;
  let isItalic = false;
  let isStrike = false;
  let isCode = false;
  let isBullet = false;
  let isOrdered = false;
  let isQuote = false;
  let isCodeBlock = false;
  let canUndo = false;
  let canRedo = false;
  if (activeSnap !== null) {
    isH2 = activeSnap.h2;
    isH3 = activeSnap.h3;
    isBold = activeSnap.bold;
    isItalic = activeSnap.italic;
    isStrike = activeSnap.strike;
    isCode = activeSnap.code;
    isBullet = activeSnap.bulletList;
    isOrdered = activeSnap.orderedList;
    isQuote = activeSnap.blockquote;
    isCodeBlock = activeSnap.codeBlock;
    canUndo = activeSnap.canUndo;
    canRedo = activeSnap.canRedo;
  }

  let sourceBtnLabel = '源码';
  if (props.sourceMode) {
    sourceBtnLabel = '视图';
  }

  return (
    <div className="jb-m-rte-toolbar" role="toolbar" aria-label="富文本格式与上传工具栏">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={handleFilePicked}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={handleFilePicked}
      />

      <ToolbarBtn
        label="上传图片"
        disabled={uploadDisabled}
        onAction={() => {
          if (imageInputRef.current !== null) {
            imageInputRef.current.click();
          }
        }}
      >
        <antdIcons.PictureOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="挂载文件附件"
        disabled={uploadDisabled}
        onAction={() => {
          if (fileInputRef.current !== null) {
            fileInputRef.current.click();
          }
        }}
      >
        <antdIcons.PaperClipOutlined />
      </ToolbarBtn>

      <span className="jb-m-rte-toolbar__sep" aria-hidden="true" />

      <ToolbarBtn
        label="二级标题"
        active={isH2}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleHeading({ level: 2 }).run();
          }
        }}
      >
        <span className="jb-m-rte-toolbar__txt">H2</span>
      </ToolbarBtn>

      <ToolbarBtn
        label="三级标题"
        active={isH3}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleHeading({ level: 3 }).run();
          }
        }}
      >
        <span className="jb-m-rte-toolbar__txt">H3</span>
      </ToolbarBtn>

      <ToolbarBtn
        label="加粗"
        active={isBold}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleBold().run();
          }
        }}
      >
        <antdIcons.BoldOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="斜体"
        active={isItalic}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleItalic().run();
          }
        }}
      >
        <antdIcons.ItalicOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="删除线"
        active={isStrike}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleStrike().run();
          }
        }}
      >
        <antdIcons.StrikethroughOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="行内代码"
        active={isCode}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleCode().run();
          }
        }}
      >
        <antdIcons.CodeOutlined />
      </ToolbarBtn>

      <span className="jb-m-rte-toolbar__sep" aria-hidden="true" />

      <ToolbarBtn
        label="无序列表"
        active={isBullet}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleBulletList().run();
          }
        }}
      >
        <antdIcons.UnorderedListOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="有序列表"
        active={isOrdered}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleOrderedList().run();
          }
        }}
      >
        <antdIcons.OrderedListOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="引用块"
        active={isQuote}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleBlockquote().run();
          }
        }}
      >
        <span className="jb-m-rte-toolbar__txt">“”</span>
      </ToolbarBtn>

      <ToolbarBtn
        label="代码块"
        active={isCodeBlock}
        disabled={richDisabled}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().toggleCodeBlock().run();
          }
        }}
      >
        <antdIcons.CodeSandboxOutlined />
      </ToolbarBtn>

      <span className="jb-m-rte-toolbar__sep" aria-hidden="true" />

      <ToolbarBtn
        label="撤销"
        disabled={richDisabled || !canUndo}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().undo().run();
          }
        }}
      >
        <antdIcons.UndoOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="重做"
        disabled={richDisabled || !canRedo}
        onAction={() => {
          if (editor !== null) {
            editor.chain().focus().redo().run();
          }
        }}
      >
        <antdIcons.RedoOutlined />
      </ToolbarBtn>

      <ToolbarBtn
        label="切换 Markdown 源码与富文本视图"
        active={props.sourceMode}
        disabled={props.disabled}
        onAction={props.onToggleSourceMode}
      >
        <span className="jb-m-rte-toolbar__txt">{sourceBtnLabel}</span>
      </ToolbarBtn>
    </div>
  );
}
